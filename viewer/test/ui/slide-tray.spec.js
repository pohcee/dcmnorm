const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder, writeSlideFolder } = require("./write-helpers");

// The slide tray (src/viewer/slide-tray.js, slide-tray-model.js) and the load ahead of the next slide
// (slide-viewport.js setAhead), in the local viewer: synthetic slides (test/fixtures.mjs syntheticSlide) with the Specimen
// module, and a CT of the same study between them.
// Debug hooks: viewportGrid.activeController (slideViewport, slideTrayState), window.__dvSource.requestLog.

const TEST_DIR = path.resolve(__dirname, "..");
let tmp;
const folder = (name) => path.join(tmp, name);
const small = { columns: 1024, rows: 768, tile: 256, levels: [1, 4] };

test.beforeAll(async () => {
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-slide-tray-"));
  // Series 1, (CT 2), 3 and 4: three slides; the first has a LABEL and an OVERVIEW, which the tray never shows.
  await writeSlideFolder(wasm, tmp, "tray/a", { ...small, series: 1, extras: ["LABEL", "OVERVIEW"],
    specimen: { id: "A1", shortDescription: "Part A", stains: ["hematoxylin stain", "water soluble eosin stain"], container: "GLASS-1" } });
  await writeSlideFolder(wasm, tmp, "tray/c", { ...small, series: 3, specimen: { id: "B1", stains: ["Ki-67 antibody"] } });
  await writeSlideFolder(wasm, tmp, "tray/d", { ...small, series: 4 });
  for (const f of F.slideStudyCt(wasm, { series: 2 })) {
    const out = path.join(tmp, "tray/ct", f.name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.bytes);
  }
  await writeSlideFolder(wasm, tmp, "single", { ...small, series: 1, specimen: { id: "S1", stains: ["eosin stain"] } });
});

test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test.beforeEach(async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
});

const active = (page) => page.locator(".viewport-pane.active");
const tray = (page) => active(page).locator(".slide-tray");
const items = (page) => tray(page).locator(".slide-tray-item");
const hudLine = (page) => active(page).locator('.slide-hud [data-hud-menu="slideTray"]');
const shown = (page) => page.evaluate(() => { const c = typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.activeController;
  if (!c) return { series: null, slide: false, drawn: false };
  return { series: c.selectedSeries && c.selectedSeries.seriesInstanceUID, slide: !!(c.slideViewport && c.slideViewport.active), drawn: !!(c.slideViewport && c.slideViewport.hasDrawn) }; });
let STUDY = null;
// The study opens with the CT beside the first slide: the slide's pane is made the active one.
async function openTray(page) {
  await openFolder(page, folder("tray"));
  await expect.poll(() => page.evaluate(() => typeof DV.viewportGrid !== "undefined" && !!DV.viewportGrid
    && DV.viewportGrid.controllers.some((c) => c.slideViewport && c.slideViewport.active)), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(DV.viewportGrid.controllers.findIndex((c) => c.slideViewport && c.slideViewport.active)));
  await expect.poll(async () => (await shown(page)).slide).toBe(true);
  STUDY = await page.evaluate(() => DV.viewportGrid.activeController.studyEntry.studyInstanceUID);
}
const uid = (n) => `${STUDY}.${n}`;

test("a study of three slides has a tray of their thumbnails, each named by its specimen and stain, the one shown marked", async ({ page }) => {
  await openTray(page);
  expect((await shown(page)).series).toBe(uid(1));
  await expect(tray(page)).toBeVisible();
  await expect(items(page)).toHaveCount(3);
  await expect(items(page).locator(".slide-tray-label")).toHaveText(["Part A · H&E", "B1 · Ki-67 antibody", "Series 4"]);
  await expect(items(page).nth(0)).toHaveAttribute("aria-current", "true");
  await expect(tray(page).locator('[aria-current="true"]')).toHaveCount(1);
  await expect(items(page).nth(0)).toHaveAttribute("title", /Specimen: Part A[\s\S]*Stain: H&E \(hematoxylin stain, water soluble eosin stain\)[\s\S]*Slide ID: GLASS-1/);
  // Each item has the series' own thumbnail; the label is never fetched for it.
  await expect(items(page).locator(".slide-tray-thumb img")).toHaveCount(3);
  const labelSop = await page.evaluate((u) => DV.viewportGrid.activeController.studyEntry.seriesList.find((s) => s.seriesInstanceUID === u).slide.label.sopInstanceUID, uid(1));
  expect(await page.evaluate((sop) => window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length, labelSop)).toBe(0);
  // The HUD's slide line.
  await expect(hudLine(page)).toHaveText("Slide 1/3 · Part A · H&E");
  // Docked below the slide, never over it: the viewport area ends where the tray begins.
  const area = await active(page).locator(".viewport-area").boundingBox();
  const strip = await tray(page).boundingBox();
  expect(Math.abs(area.y + area.height - strip.y)).toBeLessThan(1.5);
  const canvas = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._canvasCssSizeForTest());
  expect(Math.abs(canvas.height - area.height)).toBeLessThan(1.5);
});

test(". and , step through the slides in tray order past the CT and stop at the ends; a click on a thumbnail opens that slide", async ({ page }) => {
  await openTray(page);
  await page.keyboard.press(".");
  await expect.poll(async () => (await shown(page)).series).toBe(uid(3)); // the CT (series 2) is not a slide of the tray
  await expect(items(page).nth(1)).toHaveAttribute("aria-current", "true");
  await expect(hudLine(page)).toHaveText("Slide 2/3 · B1 · Ki-67 antibody");
  await page.keyboard.press(".");
  await expect.poll(async () => (await shown(page)).series).toBe(uid(4));
  await expect.poll(async () => (await shown(page)).slide).toBe(true);
  await page.keyboard.press(".");
  await page.waitForTimeout(200);
  expect((await shown(page)).series).toBe(uid(4)); // the last: no wrap
  await page.keyboard.press(",");
  await expect.poll(async () => (await shown(page)).series).toBe(uid(3));
  await items(page).nth(0).click();
  await expect.poll(async () => (await shown(page)).series).toBe(uid(1));
  await expect.poll(async () => (await shown(page)).slide).toBe(true);
  await expect(items(page).nth(0)).toHaveAttribute("aria-current", "true");
  // The CT (Shift+↓ from the first slide): no tray, no slide line, no slide buttons; the next slide opens it again.
  await page.keyboard.press("Shift+ArrowDown");
  await expect.poll(async () => (await shown(page)).series).toBe(uid(2));
  await expect(tray(page)).toBeHidden();
  await expect(page.locator("#btn-slide-tray")).toBeHidden();
  await page.keyboard.press("Shift+ArrowDown");
  await expect.poll(async () => (await shown(page)).slide).toBe(true);
  await expect(tray(page)).toBeVisible();
});

test("the tray's three surfaces: the toolbar's buttons, the slide line's menu and the pane menu's Slides", async ({ page }) => {
  await openTray(page);
  // Toolbar: previous (disabled on the first), the tray's button (pressed), next.
  await expect(page.locator("#btn-nav-slide-prev")).toBeVisible();
  await expect(page.locator("#btn-nav-slide-prev")).toBeDisabled();
  await expect(page.locator("#btn-nav-slide-next")).toBeEnabled();
  await expect(page.locator("#btn-slide-tray")).toHaveAttribute("aria-pressed", "true");
  await page.locator("#btn-slide-tray").click();
  await expect(tray(page)).toBeHidden();
  await expect(page.locator("#btn-slide-tray")).toHaveAttribute("aria-pressed", "false");
  // Hidden, the slide fills the pane again (and is fitted to it when the next one opens).
  const area = await active(page).locator(".viewport-area").boundingBox();
  const pane = await active(page).boundingBox();
  expect(Math.abs(area.height - pane.height)).toBeLessThan(1.5);
  // The slide line's menu: previous, next, the slides (the shown one ticked), the tray.
  await hudLine(page).click();
  await expect(page.getByRole("menuitem", { name: /Previous slide/ })).toBeDisabled();
  await expect(page.getByRole("menuitemcheckbox", { name: "Part A · H&E" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("menuitemcheckbox", { name: "Series 4" })).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("menuitemcheckbox", { name: "Show the slide tray" })).toHaveAttribute("aria-checked", "false");
  await page.getByRole("menuitemcheckbox", { name: "Show the slide tray" }).click();
  await expect(tray(page)).toBeVisible();
  await hudLine(page).click();
  await page.getByRole("menuitemcheckbox", { name: "Series 4" }).click();
  await expect.poll(async () => (await shown(page)).series).toBe(uid(4));
  // The pane menu's Slides submenu: the same entries.
  await expect.poll(async () => (await shown(page)).slide).toBe(true);
  const box = await active(page).locator(".viewport-area").boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
  await page.getByRole("menuitem", { name: "Slides" }).hover();
  await expect(page.getByRole("menuitem", { name: /Next slide/ })).toBeDisabled();
  await page.getByRole("menuitem", { name: /Previous slide/ }).click();
  await expect.poll(async () => (await shown(page)).series).toBe(uid(3));
  // The tray's own button hides it.
  await tray(page).locator(".slide-tray-hide").click();
  await expect(tray(page)).toBeHidden();
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideTrayShown)).toBe(false);
});

test("a study of one slide has no tray, no slide line and no slide buttons", async ({ page }) => {
  await openFolder(page, folder("single"));
  await expect.poll(async () => (await shown(page)).slide, { timeout: 30000 }).toBe(true);
  await expect(active(page).locator('.slide-hud [data-hud-menu="slideLevel"]')).toBeVisible();
  await expect(tray(page)).toBeHidden();
  await expect(hudLine(page)).toBeHidden();
  await expect(page.locator("#btn-nav-slide-prev")).toBeHidden();
  await expect(page.locator("#btn-slide-tray")).toBeHidden();
  await expect(page.locator("#btn-nav-slide-next")).toBeHidden();
  const before = await page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.seriesInstanceUID);
  await page.keyboard.press(".");
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.seriesInstanceUID)).toBe(before);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._aheadForTest.slides.length)).toBe(0);
});

test("the next slide is loaded ahead: next opens it with no layout request and no tile request for its first view", async ({ page }) => {
  await openTray(page);
  const ahead = () => page.evaluate(() => DV.viewportGrid.activeController.slideViewport._aheadForTest);
  await expect.poll(async () => { const a = await ahead(); return a.slides.length === 1 && a.slides[0].layout && a.slides[0].tiles > 0 && a.inflight === 0; }).toBe(true);
  const loaded = await ahead();
  expect(loaded.slides[0].series).toBe(uid(3));
  // The plan is the fitted view's in this pane: here every tile of both levels (1 + 12).
  expect(loaded.slides[0].tiles).toBe(13);
  // What is asked of the source from here on, with the series of a layout request (the source is the
  // study's: a thumbnail or another pane may ask it for that series' pictures, so only slide requests count).
  await page.evaluate(() => {
    const source = DV.viewportGrid.activeController.slideViewport.source;
    const own = source.wsRequest;
    window.__asked = [];
    source.wsRequest = function (action, payload) {
      window.__asked.push({ action, series: payload && payload.seriesInstanceUID, sop: payload && payload.sopInstanceUID });
      return own.call(this, action, payload);
    };
  });
  await page.keyboard.press(".");
  await expect.poll(async () => { const s = await shown(page); return s.series === uid(3) && s.drawn; }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
  const asked = await page.evaluate((series) => {
    const sops = new Set(DV.viewportGrid.activeController.studyEntry.seriesList.find((s) => s.seriesInstanceUID === series).instances.map((i) => i.sopInstanceUID));
    return window.__asked.filter((r) => /^studies\.wsi/.test(r.action) && (r.series === series || sops.has(r.sop))).map((r) => r.action);
  }, uid(3));
  expect(asked).toEqual([]);
  // And the one after it is loaded ahead in turn.
  await expect.poll(async () => { const a = await ahead(); return a.slides.map((s) => s.series).join(); }).toBe(uid(4));
});

test("leaving a slide cancels what is being loaded ahead; a pane that leaves the slides drops it", async ({ page }) => {
  await openTray(page);
  await expect.poll(async () => (await shown(page)).drawn).toBe(true);
  // Loading ahead starts again from nothing and the reader moves on at once: what was in flight is cancelled.
  const out = await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    const sv = c.slideViewport;
    await sv._idleForTest();
    const next = c.studyEntry.seriesList[2];
    sv.setAhead([]);
    sv.setAhead([next]);
    const inflight = sv._aheadForTest.inflight;
    const cancelled = sv._aheadForTest.cancelled;
    c.stepSlide(1);
    return { inflight, before: cancelled, after: sv._aheadForTest.cancelled };
  });
  expect(out.inflight).toBeGreaterThan(0);
  expect(out.after - out.before).toBe(out.inflight);
  // The CT: nothing is kept for the slides.
  await expect.poll(async () => (await shown(page)).slide).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.openSlideSeries(0));
  await expect.poll(async () => (await shown(page)).series).toBe(uid(1));
  await page.keyboard.press("Shift+ArrowDown");
  await expect.poll(async () => (await shown(page)).series).toBe(uid(2));
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._aheadForTest.slides.length)).toBe(0);
});
