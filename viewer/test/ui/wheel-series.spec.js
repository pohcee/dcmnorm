const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openA1Series, openFindings, openFolder } = require("./write-helpers");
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

// A host with a reading station, which may not see the screens until the reader allows it. With `secondaries`, its other
// screens, whose windows are blocked.
async function stationHost(page, { secondaries = [] } = {}) {
  await page.addInitScript((others) => {
    window.name = "reading-primary";
    let allowed = false;
    window.DVReadingStation = {
      PRIMARY_WINDOW: "reading-primary",
      isChromeless: () => false,
      isSupported: () => true,
      permissionState: async () => (allowed ? "granted" : "prompt"),
      getScreens: async ({ prompt }) => {
        allowed = allowed || prompt;
        return allowed ? { screens: [{}, ...others] } : null;
      },
      resolve: () => ({ primary: { name: "Main", mmPerPx: 0.25 }, secondaries: others }),
      openSurface: () => null,
      load: () => ({ stations: {} }),
      summary: () => "Main",
    };
  }, secondaries);
}

// The station resolves now. The protocol is fitted again in the same task, the panes it changes follow.
async function allowScreens(page) {
  expect(await page.evaluate(() => DV.viewportGrid.surfaceCalibration())).toBe(null);
  await page.locator(".surface-bar-grant").click();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.surfaceCalibration())).toBe(0.25);
  await page.waitForTimeout(500);
}

// Opens files of patient A ({name: the end of its path}) as the protocol hangs them: nothing is clicked.
const TWO_IMAGES = { CT: "A1S1/I1", US: "A1S3/I1" };
async function openHung(page, dir, names) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const files = F.makeViewerFixtures(await F.loadWasm(), { patient: "A" });
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, end] of Object.entries(names)) {
    fs.writeFileSync(path.join(dir, name), files.find((f) => f.path.endsWith(end)).bytes);
  }
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await expect(page.locator(".viewport-pane.active .hud-quality")).toHaveText(/lossless|lossy/i, { timeout: 30000 });
}

// What the reader does to see the open study's series `index` in the active pane, which shows the other one of two.
const READER = {
  "the wheel": async (page, index) => {
    await aim(page);
    await page.mouse.wheel(0, index ? 120 : -120);
  },
  // dispatchEvent: the bar that offers "Allow window management" lies over the toolbar.
  "the next and previous series buttons": (page, index) =>
    page.locator(index ? "#btn-nav-series-next" : "#btn-nav-series-prev").dispatchEvent("click"),
  "a key image": async (page, index) => {
    await page.locator(`.thumb-item[data-index="${index}"]`).click({ button: "right" });
    await page.locator(".kis-menu button").click();
    await openFindings(page);
    await page.locator("#key-images-strip .kis-tile").click();
  },
  "a measurement of the findings panel": async (page, index) => {
    await page.evaluate((at) => {
      const { studyEntry } = DV.viewportGrid.activeController;
      const image = studyEntry.seriesList[at].instances[0];
      DV.studyStore.getMeasurementStore().add({
        type: "length", studyUid: studyEntry.studyInstanceUID, seriesUid: image.seriesInstanceUID,
        sopUid: image.sopInstanceUID, sopClass: image.sopClassUID, space: "image", points: [[4, 4], [12, 12]],
        frameIndex: 0, frameCount: 1, text: "", cal: null, gsps: null,
      });
    }, index);
    await openFindings(page);
    await page.locator("[data-fm-open]").click();
  },
};

for (const [how, choose] of Object.entries(READER)) {
  test(`a series reached by ${how} stays when the reading station resolves later`, async ({ page }, testInfo) => {
    await stationHost(page);
    await openHung(page, testInfo.outputPath("study"), TWO_IMAGES);
    const other = 1 - (await where(page)).index;
    await choose(page, other);
    await expect.poll(() => where(page).then((w) => w.index)).toBe(other);
    await allowScreens(page);
    expect((await where(page)).index).toBe(other);
  });
}

// A protocol of the reader's that hangs the prior above the current study on one window, and the current study alone on
// the main one of two screens: the first pane changes when the station resolves.
async function openPriorAbove(page, dir) {
  await stationHost(page, { secondaries: [{ name: "Right" }] });
  await page.addInitScript(() => {
    const panes = [{ study: "current" }, { study: "prior", screen: 1 }];
    const screens = [{ layout: "1x1" }, { layout: "1x1" }];
    const own = { id: "local-1", scope: "personal", name: "Prior above", enabled: true, auto: true, match: {} };
    const protocol = { ...own, layout: "1x1", screens, fold: "rows", link: false, panes, version: 1, order: null };
    localStorage.setItem("dv-hanging-protocols:local", JSON.stringify([protocol]));
  });
  await openHung(page, dir, { CT: "A1S1/I1", PRIOR: "A2S1/I1" });
  await expect.poll(() => studies(page)).toEqual([PRIOR, CURRENT]);
}
const [CURRENT, PRIOR] = ["1.2.826.0.1.3680043.10.1512.1", "1.2.826.0.1.3680043.10.1512.2"];
const studies = (page) =>
  page.evaluate(() => DV.viewportGrid.controllers.map((c) => c.studyEntry && c.studyEntry.studyInstanceUID));

test("a pane that shows what a protocol hung there gives way when the station resolves", async ({ page }, testInfo) => {
  await openPriorAbove(page, testInfo.outputPath("study"));
  await allowScreens(page);
  expect(await studies(page)).toEqual([CURRENT]);
});
