const { test, expect } = require("./fixtures");
const { openA1Series } = require("./write-helpers");
// The wheel across series (src/viewer/wheel-series.js) on the synthetic study A1: Series 3 is one RGB image.
const where = (page) => page.evaluate(() => {
  const c = DV.viewportGrid.activeController;
  return { index: c.seriesIndex, series: c.selectedSeries.seriesNumber, image: c.selectedSeriesImageIndex, frame: c.selectedFrameIndex };
});
const aim = async (page) => {
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
};

test("the wheel at the only image of a series goes to the next series with images, once per flick", async ({ page }) => {
  await openA1Series(page, 3);
  const start = await where(page);
  const target = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    return DV.wsTargetIndex(c.studyEntry.seriesList, c.seriesIndex, 1);
  });
  expect(target).toBeGreaterThan(start.index);
  await aim(page);
  await page.mouse.wheel(0, 120);
  await page.mouse.wheel(0, 120); // the same flick: ignored
  await expect.poll(() => where(page).then((w) => w.index)).toBe(target);
  await page.waitForTimeout(600);
  expect((await where(page)).index).toBe(target);
});

test("the wheel back from a one-image series opens the previous series with images on its last image and frame", async ({ page }) => {
  await openA1Series(page, 3);
  const expected = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const i = DV.wsTargetIndex(c.studyEntry.seriesList, c.seriesIndex, -1);
    const images = c.studyEntry.seriesList[i].instances.filter((inst) => inst.kind === "image");
    return { index: i, number: String(c.studyEntry.seriesList[i].seriesNumber), image: images.length - 1, frame: DV.getFrameCountForInstance(images[images.length - 1]) - 1 };
  });
  expect(expected.number).toBe("2"); // the multi-frame MR: Series 1 (CT) is before it, Series 3 here
  await aim(page);
  await page.mouse.wheel(0, -120);
  await expect.poll(() => where(page)).toMatchObject({ index: expected.index, image: expected.image, frame: expected.frame });
  await expect(page.locator(".viewport-pane.active .hud-title")).toHaveText("Series 2");
  // a multi-frame series is a stack: the wheel stops at its first frame
  await page.waitForTimeout(800);
  for (let i = 0; i < expected.frame + 2; i += 1) {
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(200);
  }
  expect((await where(page)).index).toBe(expected.index);
});

test("a horizontal swipe does not step", async ({ page }) => {
  await openA1Series(page, 3);
  const before = await where(page);
  await aim(page);
  await page.mouse.wheel(120, 0);
  await page.waitForTimeout(500);
  expect(await where(page)).toEqual(before);
});

test("the Link panel's Lines from every pane checkbox sets the link controller's choice", async ({ page }) => {
  await openA1Series(page, 3);
  await page.locator("#btn-tool-link-toggle").click();
  const box = page.locator("#link-lines-checkbox");
  await expect(box).not.toBeChecked();
  await box.check();
  expect(await page.evaluate(() => DV.viewportGrid.paneLink.linesFromEveryPane)).toBe(true);
  await box.uncheck();
  expect(await page.evaluate(() => DV.viewportGrid.paneLink.linesFromEveryPane)).toBe(false);
});

test("a horizontal swipe does not zoom in the Zoom tool either", async ({ page }) => {
  await openA1Series(page, 3);
  await page.evaluate(() => DV.viewportGrid.activeController.setViewerToolMode("zoom"));
  const zoom = () => page.evaluate(() => DV.viewportGrid.activeController.viewerImageState.zoom);
  const before = await zoom();
  await aim(page);
  await page.mouse.wheel(120, 0);
  await page.waitForTimeout(400);
  expect(await zoom()).toBe(before);
  await page.mouse.wheel(0, -120);
  await expect.poll(zoom).toBeGreaterThan(before);
});
