const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");
const { stationPage, openOn, surfacePage, showsImage } = require("./station");

// A pane's menu says what can be done with what the pane showed when it was opened. Something else in the pane, a
// patient's other study above all, or another patient's: the menu goes, and none of its entries does anything.

const FIRST = "1.2.826.0.1.3680043.10.1512.1";
const PRIOR = "1.2.826.0.1.3680043.10.1512.2";
const STACK = 4; // the series of twelve images
const menus = (page) => page.locator(".dv-viewer .vp-ctx-menu");
const entry = (page, text) => menus(page).locator(".vp-ctx-item", { hasText: text }).first();
const rightClick = (page) =>
  page.locator(".dv-viewer .viewport-pane").first().locator(".viewport-area").click({ button: "right" });
const status = (page) => page.locator("#viewer #status-text");
const marked = (page) => page.evaluate(() => globalThis.DV.KeyImages.list().length);

async function open(page) {
  await hostPage(page);
  await page.evaluate((studyUid) => window.__host.open({ studyUid }), FIRST);
  await expectImage(page);
  await page.evaluate(([uid, at]) => globalThis.DV.viewportGrid.activateSeriesInPane(0, uid, at), [FIRST, STACK]);
  await expectImage(page);
}

async function openMenu(page) {
  await rightClick(page);
  await entry(page, "Transform").hover(); // and a submenu
  await expect(menus(page)).toHaveCount(2);
}

test("a study that comes late into the pane closes the menu that was opened meanwhile", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(async (studyUid) => {
    const slow = (window.__slow = await window.__host.slow("A"));
    slow.hold("prior");
    await window.__host.mount({ source: slow.source, studyUid });
  }, FIRST);
  await expectImage(page);
  await page.evaluate((uid) => {
    window.__arrived = globalThis.DV.viewportGrid.activateSeriesInPane(0, uid, 0);
  }, PRIOR);
  await openMenu(page);
  await page.waitForTimeout(300); // nothing has come: the menu is there
  await expect(menus(page)).toHaveCount(2);
  await page.evaluate(() => {
    window.__slow.release("prior");
    return window.__arrived;
  });
  await expect(menus(page)).toHaveCount(0);
  expect(await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].studyEntry.studyInstanceUID)).toBe(PRIOR);
});

// How something else comes into a pane. Each returns at once.
const CHANGES = {
  "another series": (pane, [first]) => void pane.loadStudySeries(globalThis.DV.studyStore.getEntry(first), 0),
  "another study": (pane, [, prior]) => void pane.loadStudySeries(globalThis.DV.studyStore.getEntry(prior), 0),
  "a place kept for a prior": (pane) => pane.showReserved("Looking for prior..."),
  "a study that may not be shown any more": (pane) => pane.refuseShown("Not shown: this may be a different patient"),
  "a corrected header": (pane) => {
    pane.studyEntry.metadata.PatientID = "SYN-C";
  },
};
const change = (page, how, then = "") =>
  page.evaluate(
    ([fn, ids, label]) => {
      const pane = globalThis.DV.viewportGrid.activeController;
      const row = label && [...document.querySelectorAll(".vp-ctx-item")].find((el) => el.textContent.includes(label));
      // eslint-disable-next-line no-new-func
      new Function("pane", "ids", `(${fn})(pane, ids)`)(pane, ids);
      if (row) row.click();
    },
    [how.toString(), [FIRST, PRIOR], then],
  );

test.describe("something else in the pane", () => {
  // The policy of the host's page has no 'unsafe-eval': what the tests hand over as text needs it.
  test.use({ bypassCSP: true });

  for (const [what, how] of Object.entries(CHANGES)) {
    test(`${what}: the menu closes, and an entry that is pressed before it has does nothing`, async ({ page }) => {
      await open(page);
      await page.evaluate((uid) => globalThis.DV.studyStore.getOrLoadStudy(uid), PRIOR);
      await openMenu(page);
      await change(page, how);
      await expect(menus(page)).toHaveCount(0);

      for (const label of ["Mark key image", "Auto window/level", "Rotate 90° clockwise", "Metadata"]) {
        await page.evaluate(([uid, at]) => {
          const { studyStore, viewportGrid } = globalThis.DV;
          studyStore.getEntry(uid).metadata.PatientID = "SYN-A";
          return viewportGrid.activateSeriesInPane(0, uid, at);
        }, [FIRST, STACK]);
        await expectImage(page);
        await openMenu(page);
        await change(page, how, label);
        await expect(status(page)).toContainText("The pane shows something else");
        await expect(menus(page)).toHaveCount(0);
        const did = await page.evaluate(() => {
          const pane = globalThis.DV.viewportGrid.activeController;
          return {
            marked: globalThis.DV.KeyImages.list().length,
            auto: !!pane.autoWindowLevelActive,
            rotation: pane.viewerImageState.rotation,
            metadata: document.querySelector("#viewer #instance-metadata-modal").classList.contains("in"),
          };
        });
        expect({ label, ...did }).toEqual({ label, marked: 0, auto: false, rotation: 0, metadata: false });
      }
    });
  }
});

test("another image of the same series: the menu stays, and no entry takes the new image for the one clicked on", async ({
  page,
}) => {
  await open(page);
  const step = () => page.evaluate(() => globalThis.DV.viewportGrid.activeController.navigateSeriesImages(1));
  for (const label of ["Mark key image", "Metadata", "Save image"]) {
    await openMenu(page);
    expect(await step()).toBe(true);
    await page.waitForTimeout(100);
    await entry(page, label).click();
    await expect(status(page)).toContainText("The image changed while the menu was open");
    expect(await marked(page)).toBe(0);
    await expect(page.locator("#viewer #instance-metadata-modal")).toBeHidden();
  }
  // What is for the pane, whatever image it is at, still works.
  await openMenu(page);
  await step();
  await entry(page, "Rotate 90° clockwise").click();
  expect(await page.evaluate(() => globalThis.DV.viewportGrid.activeController.viewerImageState.rotation)).toBe(90);
  // And on the image that was clicked on, all do.
  await openMenu(page);
  await entry(page, "Mark key image").click();
  expect(await marked(page)).toBe(1);
});

test("a window preset is the one that was read, not the one at its place in another image's list", async ({ page }) => {
  await open(page);
  await openMenu(page);
  await entry(page, /^Window\/level$/).hover();
  await expect(entry(page, "Bone")).toBeVisible();
  const window = () =>
    page.evaluate(() => {
      const pane = globalThis.DV.viewportGrid.activeController;
      return [pane.currentWindowCenter, pane.currentWindowWidth];
    });
  const before = await window();
  await page.evaluate(() => {
    const pane = globalThis.DV.viewportGrid.activeController;
    pane.windowLevelPresets = [{ label: "Another", center: 1, width: 2 }, ...pane.windowLevelPresets];
  });
  await entry(page, "Bone").click();
  await expect(status(page)).toContainText("The image changed while the menu was open");
  expect(await window()).toEqual(before);
});

test("a picture that is being saved is of the series it was asked of, or isn't saved", async ({ page }) => {
  await open(page);
  const downloads = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  await page.evaluate((uid) => {
    const { studyStore, viewportGrid } = globalThis.DV;
    const pane = viewportGrid.activeController;
    const saved = pane.downloadCurrentImage();
    pane.loadStudySeries(studyStore.getEntry(uid), 0);
    return saved;
  }, FIRST);
  await expect(status(page)).toContainText("Not saved: the pane shows something else now");
  expect(downloads).toEqual([]);
});

test("on another screen: a study that comes into its pane closes the menu there", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await showsImage(two);
  await rightClick(two);
  await expect(menus(two).first()).toBeVisible();
  await page.evaluate((uid) => {
    const { studyStore, viewportGrid } = globalThis.DV;
    const pane = viewportGrid.activeController;
    const at = pane.seriesIndex === 0 && pane.studyEntry.studyInstanceUID === uid ? 1 : 0;
    return pane.loadStudySeries(studyStore.getEntry(uid), at);
  }, FIRST);
  await expect(menus(two)).toHaveCount(0);
});

test("the list of series is only sorted anew: the menu stays, and its entries work", async ({ page }) => {
  await open(page);
  const index = () => page.evaluate(() => globalThis.DV.viewportGrid.activeController.seriesIndex);
  // The study is read without its first series, then, with the menu open, as it is.
  await page.evaluate(async (uid) => {
    const { studyStore } = globalThis.DV;
    const { source } = studyStore;
    const first = studyStore.getEntry(uid).seriesList[0].seriesInstanceUID;
    const ask = source.wsRequest;
    source.wsRequest = async function (type, ...rest) {
      const answer = await ask.call(this, type, ...rest);
      if (type !== "studies.metadata") return answer;
      const series = answer.metadata.series.filter((one) => one.SeriesInstanceUID !== first);
      return { ...answer, metadata: { ...answer.metadata, series } };
    };
    await studyStore.reloadStudyMetadata(uid);
    source.wsRequest = ask;
  }, FIRST);
  await expect.poll(index).toBe(STACK - 1);
  await openMenu(page);
  await page.evaluate((uid) => globalThis.DV.studyStore.reloadStudyMetadata(uid), FIRST);
  await expect.poll(index).toBe(STACK);
  await page.waitForTimeout(100); // some frames, in which the menu looks at the pane
  await expect(menus(page)).toHaveCount(2);
  await entry(page, "Mark key image").click();
  expect(await marked(page)).toBe(1);
});

test("the other part of a split series is something else, though its series UID is the same", async ({ page }) => {
  await open(page);
  await page.evaluate(([uid, at]) => {
    const { studyStore, viewportGrid } = globalThis.DV;
    const list = studyStore.getEntry(uid).seriesList;
    const whole = list[at];
    list.splice(at, 1, { ...whole, id: `${whole.id}#1` }, { ...whole, id: `${whole.id}#2` });
    return viewportGrid.activateSeriesInPane(0, uid, at);
  }, [FIRST, STACK]);
  await expectImage(page);
  await openMenu(page);
  await page.evaluate(([uid, at]) => {
    const { studyStore, viewportGrid } = globalThis.DV;
    void viewportGrid.activeController.loadStudySeries(studyStore.getEntry(uid), at + 1);
  }, [FIRST, STACK]);
  await expect(menus(page)).toHaveCount(0);
});

test.describe("a touch screen and a mouse", () => {
  test.use({ hasTouch: true });

  test("a tap opens a submenu that the mouse resting on another entry leaves open until it is moved", async ({ page }) => {
    await open(page);
    await rightClick(page);
    const resting = await entry(page, "Mark key image").boundingBox();
    const at = [resting.x + 20, resting.y + resting.height / 2];
    await page.mouse.move(...at);
    await entry(page, "Transform").tap();
    await expect(menus(page)).toHaveCount(2);
    await page.waitForTimeout(500); // the browser has told the page what is under the mouse now
    await expect(menus(page)).toHaveCount(2);
    await page.mouse.move(at[0] + 3, at[1]);
    await expect(menus(page)).toHaveCount(1);
  });
});
