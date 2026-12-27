const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openA1Series, openFindings, openFolder } = require("./write-helpers");
const { SURFACE } = require("./station");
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

// A host whose second screen ("right") comes while the study is open (allowScreens), in a window of its own. `blocked`:
// it is there from the start, and the browser doesn't open its window.
async function stationHost(page, { blocked = false } = {}) {
  test.skip(!!process.env.DV_UITEST_SITE && !blocked, "src/surface is not a part of a built site");
  await page.addInitScript(
    ([url, isBlocked]) => {
      if (window.opener) return;
      window.DV_AUTOSTART = false;
      const listeners = new Set();
      const all = [
        { id: "desk", role: "primary", mmPerPx: 0.25 },
        { id: "right", role: "viewer" },
      ];
      let known = isBlocked ? all : [];
      window.__station = {
        screens: async () => known,
        openSurface: async (id) => (isBlocked ? null : window.open(url, `screen-${id}`, "popup,width=900,height=700")),
        onScreensChanged: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        all: () => {
          known = all;
          listeners.forEach((fn) => fn());
        },
      };
    },
    [SURFACE(), blocked],
  );
}

// The other screen is there now. The protocol is fitted again, the panes it changes follow.
async function allowScreens(page) {
  expect(await page.evaluate(() => DV.viewportGrid.surfaceCalibration())).toBe(null);
  await page.evaluate(() => window.__station.all());
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.surfaceCalibration())).toBe(0.25);
  await page.waitForTimeout(500);
}

// Opens files of patient A ({name: the end of its path}) or a list of files, as the protocol hangs them: nothing is
// clicked.
const TWO_IMAGES = { CT: "A1S1/I1", US: "A1S3/I1" };
const PHANTOM = Object.fromEntries(Array.from({ length: 12 }, (_, i) => `A1S6/I${String(i + 1).padStart(2, "0")}`)
  .map((end, i) => [`CT${i}`, end]));
async function openHung(page, dir, names) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  const files = F.makeViewerFixtures(wasm, { patient: "A" });
  const list = names === "two stacks"
    ? F.tiltedPair(wasm).map((f, i) => [`CT${i}`, f.bytes])
    : Object.entries(names).map(([name, end]) => [name, files.find((f) => f.path.endsWith(end)).bytes]);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of list) fs.writeFileSync(path.join(dir, name), bytes);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await page.evaluate(() => window.__station && window.DcmnormViewer.start({ station: window.__station }) && 0);
  await openFolder(page, dir);
  await expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

// What the reader does to see the open study's series `index` in the active pane, which shows the other one of two.
const READER = {
  "the wheel": async (page, index) => {
    await aim(page);
    await page.mouse.wheel(0, index ? 120 : -120);
  },
  "the next and previous series buttons": async (page, index) => {
    const button = page.locator(index ? "#btn-nav-series-next" : "#btn-nav-series-prev");
    if (!(await button.isVisible())) await page.locator("#btn-toolbar-more").click();
    await button.click();
  },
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
  test(`a series reached by ${how} stays when another screen comes later`, async ({ page }, testInfo) => {
    await stationHost(page);
    await openHung(page, testInfo.outputPath("study"), TWO_IMAGES);
    const other = 1 - (await where(page)).index;
    await choose(page, other);
    await expect.poll(() => where(page).then((w) => w.index)).toBe(other);
    await allowScreens(page);
    expect((await where(page)).index).toBe(other);
  });
}

// A protocol of the reader's own, for every study.
async function ownProtocol(page, rules) {
  await page.addInitScript((given) => {
    const own = { id: "local-1", scope: "personal", name: "Mine", enabled: true, auto: true, match: {}, version: 1 };
    const protocol = { ...own, layout: "1x1", link: false, order: null, ...given };
    localStorage.setItem("dv-hanging-protocols:local", JSON.stringify([protocol]));
  }, rules);
}

// A protocol of the reader's that hangs the prior above the current study on one window, and the current study alone on
// the main one of two screens: the first pane changes when the other screen comes.
async function openPriorAbove(page, dir) {
  await stationHost(page);
  const panes = [{ study: "current" }, { study: "prior", screen: 1 }];
  await ownProtocol(page, { panes, screens: [{ layout: "1x1" }, { layout: "1x1" }], fold: "rows" });
  await openHung(page, dir, { CT: "A1S1/I1", PRIOR: "A2S1/I1" });
  await expect.poll(() => studies(page)).toEqual([PRIOR, CURRENT]);
}
const [CURRENT, PRIOR] = ["1.2.826.0.1.3680043.10.1512.1", "1.2.826.0.1.3680043.10.1512.2"];
const studies = (page) =>
  page.evaluate(() => DV.viewportGrid.surfaceControllers("main").map((c) => c.studyEntry && c.studyEntry.studyInstanceUID));

test("a pane that shows what a protocol hung there gives way when another screen comes", async ({ page }, testInfo) => {
  await openPriorAbove(page, testInfo.outputPath("study"));
  await allowScreens(page);
  expect(await studies(page)).toEqual([CURRENT]);
});

for (const [view, button] of [["axial", "#btn-tool-mpr"], ["3d", null]]) {
  const title = `a pane the reader put into ${view === "3d" ? "3D" : "MPR"} stays so when another screen comes`;
  test(title, async ({ page }, testInfo) => {
    await stationHost(page);
    await openHung(page, testInfo.outputPath("study"), PHANTOM);
    const shown = () => page.evaluate(() => {
      const { mprController: mpr } = DV.viewportGrid.controllers[0];
      return mpr.active && !mpr.buildingVolume ? mpr.currentView : null;
    });
    expect(await shown()).toBe(null);
    if (button) await page.locator(button).click();
    else await page.keyboard.press("v");
    await expect.poll(shown, { timeout: 20000 }).toBe(view);
    await allowScreens(page);
    expect(await shown()).toBe(view);
  });
}

test("an overlay the reader removed stays away when another screen comes", async ({ page }, testInfo) => {
  await stationHost(page);
  await ownProtocol(page, { panes: [{ study: "current", fuse: { modality: "CT" } }] });
  await openHung(page, testInfo.outputPath("study"), "two stacks");
  const overlay = () => page.evaluate(() => {
    const fusion = DV.PaneFusion.for(DV.viewportGrid.controllers[0]);
    return fusion.overlay && fusion.overlay.state;
  });
  await expect.poll(overlay, { timeout: 20000 }).toBe("ready");
  await page.evaluate(() => DV.PaneFusion.perform("remove", DV.viewportGrid, DV.viewportGrid.controllers[0]));
  expect(await overlay()).toBe(null);
  await allowScreens(page);
  expect(await overlay()).toBe(null);
});

test("the bar about other screens covers neither the patient, the tools nor the images", async ({ page }, testInfo) => {
  await stationHost(page, { blocked: true });
  await openHung(page, testInfo.outputPath("study"), TWO_IMAGES);
  const before = await page.locator("#viewport-grid").boundingBox();
  for (const width of [1440, 1000, 600]) {
    await page.setViewportSize({ width, height: 900 });
    const bar = await page.locator(".surface-bar").boundingBox();
    for (const part of ["nav.navbar", "#patient-info-bar", "#viewport-grid", ".viewer-card-series"]) {
      const box = await page.locator(part).boundingBox();
      const apart = box.y >= bar.y + bar.height - 1 || box.y + box.height <= bar.y + 1;
      expect(apart, `${part} at ${width}: ${JSON.stringify({ bar, box })}`).toBe(true);
    }
    const grid = await page.locator("#viewport-grid").boundingBox();
    expect(grid.height).toBeGreaterThan(200);
    expect(grid.y + grid.height).toBeLessThanOrEqual(871); // above the status bar
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".surface-bar-close").click();
  await expect(page.locator(".surface-bar")).toHaveCount(0);
  const after = await page.locator("#viewport-grid").boundingBox();
  expect(after.height).toBeGreaterThan(before.height); // its room goes back to the images
});
