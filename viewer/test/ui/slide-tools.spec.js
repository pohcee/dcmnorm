const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, opfsStudy, startOnOpfs, opfsFiles, writeSlideFolder } = require("./write-helpers");

// The pathology tools on a whole slide (src/viewer/measurements.js): polygon ROI, count points by class, the count line of
// the slide's overlay (slide-hud.js) and its menu, and the slide SR they are saved in (src/core/objects/slide-sr.js),
// read back as the reader's own editable work. The slide is copied into the browser's private file system (OPFS) and
// opened through a DirectoryProvider, so the page has a DirectorySink.

const TEST_DIR = path.resolve(__dirname, "..");
const FOLDER = "slide-study";
let tmp;

test.beforeAll(async () => {
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-slide-tools-"));
  await writeSlideFolder(wasm, tmp, FOLDER, { columns: 2048, rows: 1536, tile: 256, levels: [1, 4] });
});
test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const slideActive = (page) => page.evaluate(() => {
  const c = typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.activeController;
  return !!(c && c.slideViewport && c.slideViewport.active);
});

async function open(page) {
  await initPage(page);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, FOLDER, path.join(tmp, FOLDER));
  await startOnOpfs(page, FOLDER);
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // The whole base level in view at 1:4.
  await page.evaluate(async () => {
    const s = DV.viewportGrid.activeController.slideViewport;
    s.applySlideView({ ...s.getSlideView(), centerX: 1024, centerY: 768, scale: 0.25 });
    await s._idleForTest();
  });
}

async function reopen(page) {
  await page.reload();
  await page.waitForFunction(() => !!window.DcmnormViewer);
  await startOnOpfs(page, FOLDER);
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
}

const clickBase = async (page, points, opts = {}) => {
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  for (const p of points) {
    const s = await page.evaluate((q) => DV.viewportGrid.activeController.slideViewport.baseToScreen(q), p);
    await page.mouse.click(box.x + s[0], box.y + s[1], opts);
  }
};

const slideRecords = (page) => page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.store().list()
  .filter((r) => r.space === "slide")
  .map((r) => ({ type: r.type, points: r.points, cls: r.cls, text: r.text, readOnly: !!r.readOnly, uid: r.uid }))
  .sort((a, b) => (a.type + a.points[0]).localeCompare(b.type + b.points[0])));

const countLine = (page) => page.locator(".viewport-pane.active .slide-hud [data-hud-menu='slideCount']");

test("length, polygon and count points of two classes on a slide: saved as a slide SR, back editable after a reload", async ({ page }) => {
  await open(page);
  await expect(countLine(page)).toBeHidden(); // no count point, Count not in use
  await page.keyboard.press("m");
  await clickBase(page, [[200, 200], [600, 200]]);
  // Polygon: click the corners, Enter closes it.
  await page.keyboard.press("u");
  await clickBase(page, [[800, 400], [1600, 400], [1600, 1200], [800, 1200]]);
  await page.keyboard.press("Enter");
  // Count: two points of the first class inside the polygon, one outside; Shift+N, one of the second class inside.
  await page.keyboard.press("d");
  await expect(countLine(page)).toBeVisible();
  await clickBase(page, [[1000, 600], [1200, 800], [300, 1300]]);
  await page.keyboard.press("Shift+D");
  await clickBase(page, [[1400, 1000]]);
  const records = await slideRecords(page);
  expect(records.map((r) => r.type)).toEqual(["count", "count", "count", "count", "length", "polygon"]);
  expect(records.filter((r) => r.type === "count").map((r) => r.cls).sort()).toEqual([0, 0, 0, 1]);
  expect(records.every((r) => /^2\.25\.\d+$/.test(r.uid || ""))).toBe(true);
  // The count line: each class's points; the polygon lists the points of each class inside it.
  await expect(countLine(page)).toHaveText("Count: 3 · 1 · 0 · 0");
  const shown = await page.evaluate(() => [...document.querySelectorAll(".viewport-pane.active svg.viewer-measurements text tspan")].map((t) => t.textContent));
  // 800 x 800 px at 0.5 µm: 0.16 mm², so 2 / 0.16 = 12.5 and 1 / 0.16 = 6.25 per mm².
  expect(shown).toEqual(expect.arrayContaining(["160000 µm²", "Class 1: 2 (13/mm²)", "Class 2: 1 (6.3/mm²)"]));
  await expect(page.locator(".viewport-pane.active svg.viewer-measurements circle.measure-dot")).toHaveCount(4);

  await page.locator("#dv-btn-save").click();
  await expect(page.locator("#status-text")).toContainText("Saved 1 object");
  const files = await opfsFiles(page, FOLDER);
  expect(files).toHaveLength(1);

  await reopen(page);
  // The same records (by their tracking UIDs, points and classes), editable.
  const key = (list) => list.map((r) => JSON.stringify([r.uid, r.type, r.cls, r.points.map((p) => p.map(Math.round))])).sort();
  await expect.poll(async () => key(await slideRecords(page))).toEqual(key(records));
  expect((await slideRecords(page)).every((r) => !r.readOnly)).toBe(true);
  await expect(countLine(page)).toHaveText("Count: 3 · 1 · 0 · 0");
  await expect(page.locator(".viewport-pane.active svg.viewer-measurements circle.measure-dot")).toHaveCount(4);
});

test("the count line's menu chooses the class, renames it and clears it", async ({ page }) => {
  await open(page);
  await page.keyboard.press("d");
  await clickBase(page, [[500, 500], [600, 600]]);
  await expect(countLine(page)).toHaveText("Count: 2 · 0 · 0 · 0");
  // Choose the third class: the next point is of it.
  await countLine(page).click();
  await page.getByRole("menuitemcheckbox", { name: "Class 3 (0)" }).click();
  expect(await page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.countClass)).toBe(2);
  await clickBase(page, [[700, 700]]);
  await expect(countLine(page)).toHaveText("Count: 2 · 0 · 1 · 0");
  // Rename it: its points carry the name.
  page.once("dialog", (dialog) => dialog.accept("Mitosis"));
  await countLine(page).click();
  await page.getByRole("menuitem", { name: "Rename Class 3…" }).click();
  await expect(countLine(page)).toHaveAttribute("title", /Mitosis: 1/);
  expect((await slideRecords(page)).filter((r) => r.cls === 2).map((r) => r.text)).toEqual(["Mitosis"]);
  // Clear it: its points go, the others stay.
  await countLine(page).click();
  await page.getByRole("menuitem", { name: "Clear Mitosis" }).click();
  await expect(countLine(page)).toHaveText("Count: 2 · 0 · 0 · 0");
});

test("on a slide the toolbar's measure panel and the pane menu offer polygon and count; the panel's count section chooses the class", async ({ page }) => {
  await open(page);
  await page.locator("#btn-tool-measure-toggle").click();
  const panel = page.locator("#measure-tool-panel");
  for (const tool of ["polygon", "count", "arrow", "text"]) await expect(panel.locator(`[data-measure-tool="${tool}"]`)).toBeVisible();
  await expect(panel.locator('[data-measure-tool="cobb"]')).toBeHidden();
  await panel.locator('[data-measure-tool="count"]').click();
  await expect(page.locator("#measure-count-panel")).toBeVisible();
  await page.locator('#measure-count-panel [data-count-class="1"]').click();
  expect(await page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.countClass)).toBe(1);
  await expect(page.locator('#measure-count-panel [data-count-class="1"]')).toHaveAttribute("aria-pressed", "true");
  await clickBase(page, [[1600, 1200]]); // clear of the panel
  await expect(page.locator('#measure-count-panel [data-count-class="1"]')).toContainText("Class 2: 1");
  await page.locator("#btn-tool-measure-toggle").click(); // the panel closes
  // The pane menu: Measure has Polygon ROI and Count, and a Count class submenu.
  await page.locator(".viewport-pane.active .viewport-area").click({ button: "right", position: { x: 20, y: 200 } });
  await page.getByRole("menuitem", { name: "Measure" }).hover();
  await expect(page.getByRole("menuitemcheckbox", { name: /Polygon ROI/ })).toBeVisible();
  await expect(page.getByRole("menuitemcheckbox", { name: /^Count/ })).toBeVisible();
  await page.getByRole("menuitem", { name: "Count class" }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Class 4 (0)" }).click();
  expect(await page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.countClass)).toBe(3);
});

test("arrow and text annotations on a slide are saved and come back", async ({ page }) => {
  await open(page);
  await page.keyboard.press("q");
  await clickBase(page, [[300, 300], [500, 500]]);
  await page.keyboard.press("t");
  await clickBase(page, [[900, 300]]);
  await page.keyboard.type("Margin");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await slideRecords(page)).map((r) => r.type)).toEqual(["arrow", "text"]);
  await page.locator("#dv-btn-save").click();
  await expect(page.locator("#status-text")).toContainText("Saved 1 object");
  await reopen(page);
  await expect.poll(async () => (await slideRecords(page)).map((r) => [r.type, r.text])).toEqual([["arrow", ""], ["text", "Margin"]]);
});
