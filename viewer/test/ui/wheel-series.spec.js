const { test, expect } = require("./fixtures");
const { openA1Series } = require("./write-helpers");
// The wheel across series (src/viewer/wheel-series.js) on the synthetic study A1: Series 3 is one RGB image.
const where = (page) => page.evaluate(() => {
  const c = viewportGrid.activeController;
  return { index: c.seriesIndex, image: c.selectedSeriesImageIndex };
});

test("the wheel at the only image of a series goes to the next series with images, once per flick", async ({ page }) => {
  await openA1Series(page, 3);
  const start = await where(page);
  const target = await page.evaluate(() => {
    const c = viewportGrid.activeController;
    return wsTargetIndex(c.studyEntry.seriesList, c.seriesIndex, 1);
  });
  expect(target).toBeGreaterThan(start.index);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 120);
  await page.mouse.wheel(0, 120); // the same flick: ignored
  await expect.poll(() => where(page).then((w) => w.index)).toBe(target);
  await page.waitForTimeout(600);
  expect((await where(page)).index).toBe(target);
  // Whatever it landed on, a stack stops at its first image, a one-image series goes back to Series 3
  const landed = await page.evaluate(() => viewportGrid.activeController.selectedSeries.instances.filter((i) => i.kind === "image").length);
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(800);
  expect((await where(page)).index).toBe(landed === 1 ? start.index : target);
});
