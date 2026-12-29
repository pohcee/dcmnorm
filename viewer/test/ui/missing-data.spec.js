const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder, openFiles, repoFile } = require("./write-helpers");

// "Image data missing" over a picture whose file lacks part of its data (docs/viewer.md "Image data missing"): on every picture
// that is made from such an image, and on no other.

let tmp;
test.beforeAll(async () => {
  const F = await import(path.resolve(__dirname, "../fixtures.mjs"));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-missing-"));
  // The 3rd of 8 slices lacks data; the last only its end marker, which is no loss.
  for (const f of F.missingDataSeries(await F.loadWasm(), { count: 8, lacking: [2], endless: [7] })) {
    const out = path.join(tmp, f.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.bytes);
  }
});
test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});
test.beforeEach(async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
});

const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();
const label = (page) => pane(page).locator(".viewer-data-missing");
const controller = (page, fn, arg) => page.evaluate(`(${fn})(DV.viewportGrid.activeController, ${JSON.stringify(arg)})`);

test("on the image that lacks data and on no other; with tiles, in a plane and in 3D on what has it", async ({ page }) => {
  await openFolder(page, tmp);
  await expect(pane(page)).toHaveAttribute("data-picture", "full", { timeout: 30000 });
  await expect(label(page)).toBeHidden();
  await page.locator("#viewport-grid .viewport-area").first().hover();
  const step = async (key, n) => {
    await page.keyboard.press(key);
    await expect.poll(() => controller(page, (c) => c.selectedSeriesImageIndex)).toBe(n);
  };
  await step("ArrowDown", 1);
  await expect(label(page)).toBeHidden();
  await step("ArrowDown", 2);
  await expect(label(page)).toBeVisible();
  await expect(label(page)).toHaveText("Image data missing", { useInnerText: true });

  // The long words: on hover, and on a click (a touch).
  const words = label(page).locator("button");
  await expect(words).toHaveAttribute("title", /lacks part of this image's data/);
  await words.click();
  await expect(words).toHaveAttribute("aria-expanded", "true");
  await expect(label(page)).toContainText("detail may be lost", { useInnerText: true });
  await words.click();
  await expect(label(page)).toHaveText("Image data missing", { useInnerText: true });

  await page.locator("#viewport-grid .viewport-area").first().hover();
  await step("ArrowDown", 3);
  await expect(label(page)).toBeHidden();
  await step("End", 7);
  await expect(label(page)).toBeHidden();

  // 2x2 tiles: images 1 to 4 have it, 5 to 8 don't.
  await step("Home", 0);
  expect(await controller(page, (c) => c.setTileGrid("2x2"))).toBe(true);
  await expect(label(page)).toBeVisible();
  await page.keyboard.press("PageDown");
  await expect(label(page)).toBeHidden();
  await controller(page, (c) => c.setTileGrid("1x1"));

  await step("End", 7);
  await controller(page, (c) => void c.setMprView("coronal"));
  await expect(label(page)).toBeVisible({ timeout: 60000 });
  await expect(words).toHaveAttribute("title", /some of these images/);
  await controller(page, (c) => void c.toggleVolumeRendering());
  await expect(pane(page).locator(".hud-subtitle")).toHaveText(/^3D · /, { timeout: 90000 });
  await expect(label(page)).toBeVisible();
});

test("on the frame of a multi-frame image that lacks data", async ({ page }) => {
  await openFiles(page, [repoFile("jpeg2000_missing_data.dcm")]);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await expect(label(page)).toBeHidden();
  await page.locator("#viewport-grid .viewport-area").first().hover();
  for (const isShown of [true, false]) {
    await page.keyboard.press("ArrowDown");
    await (isShown ? expect(label(page)).toBeVisible() : expect(label(page)).toBeHidden());
  }
});
