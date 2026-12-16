const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openA1Series, openFolder } = require("./write-helpers");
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

// A host with a reading station of one screen, which may not see the screens until the reader allows it.
async function stationHost(page) {
  await page.addInitScript(() => {
    window.name = "reading-primary";
    let allowed = false;
    window.DVReadingStation = {
      PRIMARY_WINDOW: "reading-primary",
      isChromeless: () => false,
      isSupported: () => true,
      permissionState: async () => (allowed ? "granted" : "prompt"),
      getScreens: async ({ prompt }) => {
        allowed = allowed || prompt;
        return allowed ? { screens: [{}] } : null;
      },
      resolve: () => ({ primary: { name: "Main", mmPerPx: 0.25 }, secondaries: [] }),
      load: () => ({ stations: {} }),
      summary: () => "Main",
    };
  });
}

// Opens study A1 with two series of one image, as the protocol hangs it: nothing is clicked.
async function openTwoImages(page, dir) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const files = F.makeViewerFixtures(await F.loadWasm(), { patient: "A" });
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, file] of [["CT", "A1S1/I1"], ["US", "A1S3/I1"]]) {
    fs.writeFileSync(path.join(dir, name), files.find((f) => f.path.endsWith(file)).bytes);
  }
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await expect(page.locator(".viewport-pane.active .hud-quality")).toHaveText(/lossless|lossy/i, { timeout: 30000 });
}

for (const how of ["the wheel", "the next and previous series buttons"]) {
  test(`a series reached by ${how} stays when the reading station resolves later`, async ({ page }, testInfo) => {
    await stationHost(page);
    await openTwoImages(page, testInfo.outputPath("study"));
    const hung = (await where(page)).index;
    const step = hung === 0 ? 1 : -1;
    if (how === "the wheel") {
      await aim(page);
      await page.mouse.wheel(0, 120 * step);
    } else {
      // dispatchEvent: the bar that offers "Allow window management" lies over the toolbar.
      await page.locator(step > 0 ? "#btn-nav-series-next" : "#btn-nav-series-prev").dispatchEvent("click");
    }
    await expect.poll(() => where(page).then((w) => w.index)).toBe(hung + step);
    await page.locator(".surface-bar-grant").click();
    await expect(page.locator(".surface-bar")).toHaveCount(0);
    expect(await page.evaluate(() => DV.viewportGrid.surfaceCalibration())).toBe(0.25); // it did resolve
    await page.waitForTimeout(500);
    expect((await where(page)).index).toBe(hung + step);
  });
}

test("an untouched pane takes the protocol's series when the station resolves", async ({ page }, testInfo) => {
  await stationHost(page);
  await openTwoImages(page, testInfo.outputPath("study"));
  const hung = (await where(page)).index;
  await page.evaluate((index) => DV.viewportGrid.activeController._selectSeriesIndex(index), 1 - hung);
  await page.locator(".surface-bar-grant").click();
  await expect.poll(() => where(page).then((w) => w.index)).toBe(hung);
});
