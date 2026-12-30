const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { test, expect } = require("./fixtures");
const { openFolder } = require("./write-helpers");

// A mask that was saved as images with the window of the scan it was drawn on (docs/viewer.md "Two values"): both of its values are
// the same grey in that window.
const kit = () => import(path.resolve(__dirname, "../idc-archive.mjs"));
async function folder(series) {
  const { image } = await kit();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-two-"));
  series.forEach((levels, s) => levels.forEach((level, i) => fs.writeFileSync(path.join(tmp, `${s}-${i}.dcm`), image(1, s + 1, i + 1, { levels: [level] }).bytes)));
  made.push(tmp);
  return tmp;
}
const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();
const note = (page) => pane(page).locator(".viewer-two-values");
const at = (page) => page.evaluate(() => { const c = DV.viewportGrid.activeController; return [c.selectedSeriesImageIndex, c.currentWindowCenter, c.currentWindowWidth]; });
const open = async (page, levels) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  const tmp = await folder([levels]);
  await openFolder(page, tmp);
  await expect(pane(page)).toHaveAttribute("data-picture", "full", { timeout: 30000 });
};
// Not before the page is done with them: it goes on reading the images after the first is shown.
const made = [];
test.afterEach(() => { for (const tmp of made.splice(0)) fs.rmSync(tmp, { recursive: true, force: true }); });

test("a mask is shown in black and white, at an image that holds some of it, and the pane says so", async ({ page }) => {
  await open(page, [0, 0, 0, 7, 0, 0]);
  await expect.poll(() => at(page), { timeout: 20000 }).toEqual([3, 4, 8]);
  await expect(note(page)).toHaveText("Two values", { useInnerText: true });
  const label = note(page).locator(".data-missing-label");
  await label.click();
  await expect(note(page)).toContainText("only two values, 0 and 7", { useInnerText: true });
  await expect(note(page).locator(".two-values-go")).toBeHidden();
  // From an image that holds nothing there is a way back.
  await page.locator("#viewport-grid .viewport-area").first().hover();
  await page.keyboard.press("Home");
  await expect.poll(() => at(page)).toEqual([0, 4, 8]);
  await note(page).getByRole("button", { name: "Go to image 4, which holds most of it" }).click();
  await expect.poll(() => at(page)).toEqual([3, 4, 8]);
  // The reader's own window counts, and nothing is said of it.
  await page.evaluate(() => DV.viewportGrid.activeController.updateWindowLevel(100, 200));
  await expect(note(page)).toBeHidden();
});

test("a scan of few values, and a mask that its window shows, stay as they are", async ({ page }) => {
  await open(page, [0, 3, 7, 5]); // the border is 0
  await page.waitForTimeout(500);
  expect(await at(page)).toEqual([0, 128, 256]);
  await expect(note(page)).toBeHidden();
  await open(page, [0, 0, 200, 0]);
  await page.waitForTimeout(500);
  expect(await at(page)).toEqual([0, 128, 256]);
  await expect(note(page)).toBeHidden();
});

test("the window and the image of a saved view win, also where the window is the file's own", async ({ page }) => {
  await open(page, [0, 0, 0, 7, 0, 0]);
  for (const window of [{ center: 128, width: 256 }, { center: 4, width: 8 }]) {
    await page.evaluate((window) => {
      const c = DV.viewportGrid.activeController;
      const { sopInstanceUID: sop, seriesInstanceUID: series } = c.selectedSeries.instances[1];
      return c.applyViewState({ study: c.studyEntry.studyInstanceUID, series, sop, view: { window } });
    }, window);
    await page.waitForTimeout(700);
    expect(await at(page)).toEqual([1, window.center, window.width]);
    await expect(note(page)).toBeHidden();
  }
});
