const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// A protocol made of what is on screen, for a pair of studies (docs/viewer.md "Hanging protocols"): a PET/CT and the slides of
// the same patient, arranged and changed by the reader, saved in the dialog, and hung again from either study and for another
// patient whose studies are written differently (test/fixtures.mjs petCtWithSlides). And the same screen kept as one patient's
// saved state.

let files;
let PAIR;
test.beforeAll(async () => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  PAIR = F.PAIR;
  files = Object.fromEntries(["C", "D"].map((which) => [which, F.petCtWithSlides(wasm, which).files.map((f) => ({ path: f.path, base64: Buffer.from(f.bytes).toString("base64") }))]));
});

const $ = (page, selector) => page.locator(`#viewer ${selector}`);
const pictures = (page, count) => expect($(page, '.viewport-pane[data-picture="full"], .viewport-pane[data-picture="reduced"], .viewport-pane:has(.viewer-tile-canvas:not([hidden]))').first()).toBeVisible({ timeout: 30000 })
  .then(() => expect($(page, ".viewport-pane")).toHaveCount(count, { timeout: 30000 }));

async function open(page, patient, studyUid) {
  await hostPage(page, { files });
  await page.evaluate(async ({ patient: who, studyUid: uid }) => {
    const { load } = await import(window.__host.module);
    await load(document.body);
    const source = globalThis.DVStudySource.wasm({ provider: await window.__host.provider(who) });
    return window.__host.open({ source, studyUid: uid });
  }, { patient, studyUid });
}

// What each pane shows, in words that mean the same for every patient.
const shown = (page) =>
  page.evaluate(() => {
    const { DV } = globalThis;
    const { viewportGrid: grid } = DV;
    return grid.controllers.map((c) => {
      const series = c.selectedSeries;
      if (!series) return null;
      const mpr = c.mprController.active ? c.mprController : null;
      const unit = series.slide ? null : DV.hangingLook.lookOf(c).look;
      const fusion = c._fusion && c._fusion.overlay ? c._fusion.overlay : null;
      return {
        study: c.studyEntry.metadata.Modality === "SM" || series.slide ? "slides" : "petct",
        series: series.slide ? `slide ${series.seriesNumber}` : `${series.modality}${/UNCORRECTED/.test(series.seriesDescription) ? " uncorrected" : ""}`,
        view: mpr ? mpr.currentView : null,
        window: (unit && unit.window) || null,
        slab: (unit && unit.slab) || null,
        overlay: fusion ? `${fusion.seriesInfo.modality}${/UNCORRECTED/.test(fusion.seriesInfo.seriesDescription) ? " uncorrected" : ""} ${fusion.colormap} ${fusion.opacity}` : null,
        group: `${grid.paneLink.groupOf(c)}${grid.paneLink.paneAspect(c, "linkWindowLevel") ? "" : ", own window"}`,
      };
    });
  });

// The reader's work: PET/CT on the left in three ways, the two slides on the right.
async function arrange(page, { petCt, slides }) {
  await pictures(page, await $(page, ".viewport-pane").count());
  await page.evaluate(async (uids) => {
    const { DV } = globalThis;
    const { viewportGrid: grid, studyStore } = DV;
    const pet = await studyStore.getOrLoadStudy(uids.petCt);
    const slide = await studyStore.getOrLoadStudy(uids.slides);
    const at = (entry, test) => entry.seriesList.findIndex(test);
    grid.setLayout("2x4", { autoFill: false });
    const ct = at(pet, (s) => s.modality === "CT");
    const corrected = at(pet, (s) => s.modality === "PT" && !/UNCORRECTED/.test(s.seriesDescription));
    await grid.activateSeriesInPane(0, uids.petCt, ct);
    await grid.activateSeriesInPane(1, uids.petCt, ct);
    await grid.activateSeriesInPane(3, uids.slides, at(slide, (s) => String(s.seriesNumber) === "1"));
    await grid.activateSeriesInPane(2, uids.petCt, corrected);
    await grid.activateSeriesInPane(4, uids.petCt, corrected);
    await grid.activateSeriesInPane(6, uids.slides, at(slide, (s) => String(s.seriesNumber) === "2"));
  }, { petCt, slides });
  const built = (n) => expect.poll(() => page.evaluate((i) => {
    const c = globalThis.DV.viewportGrid.controllers[i];
    return c.mprController.active && !c.mprController.buildingVolume;
  }, n), { timeout: 60000 }).toBe(true);
  await page.evaluate(() => globalThis.DV.viewportGrid.controllers[1].setMprView("coronal"));
  await built(1);
  await page.evaluate(() => globalThis.DV.viewportGrid.controllers[4].setMprView("coronal"));
  await built(4);
  await page.evaluate(async () => {
    const { DV } = globalThis;
    const { viewportGrid: grid } = DV;
    const [axial, , pet, , slab] = grid.controllers;
    axial.updateWindowLevel(-600, 1500);
    pet.updateWindowLevel(3 / DV.pixelUnit(DV.findInstanceMetadataInStudy(pet.studyEntry.metadata, pet.selectedSeries.seriesInstanceUID, pet.getSelectedImageInstance().sopInstanceUID), "PT").factor, 6 / DV.pixelUnit(DV.findInstanceMetadataInStudy(pet.studyEntry.metadata, pet.selectedSeries.seriesInstanceUID, pet.getSelectedImageInstance().sopInstanceUID), "PT").factor);
    slab.mprController.setSlabProjection("mip");
    slab.mprController.setSlabThickness(20);
    const fusion = DV.PaneFusion.for(grid.controllers[1]);
    await fusion.startOverlay(pet.studyEntry, pet.selectedSeries, { colormap: "hot-iron", opacity: 0.4 });
    grid.setLinkEnabled(true);
    grid.paneLink.setPaneGroup(grid.controllers[3], "B");
    grid.paneLink.setPaneGroup(grid.controllers[6], "B");
    // A CT's window is no PET's.
    grid.controllers.forEach((c) => grid.paneLink.setPaneAspect(c, "linkWindowLevel", false));
  });
}

const menu = async (page, text) => {
  await $(page, "#btn-protocol-select button").first().click();
  await $(page, "#protocol-select-menu").getByText(text).click();
};

const ARRANGED = [
  { study: "petct", series: "CT", view: null, window: { center: -600, width: 1500, unit: "HU" }, slab: null, overlay: null, group: "A, own window" },
  { study: "petct", series: "CT", view: "coronal", window: null, slab: null, overlay: "PT hot-iron 0.4", group: "A, own window" },
  { study: "petct", series: "PT", view: null, window: { center: 3, width: 6, unit: "SUVbw" }, slab: null, overlay: null, group: "A, own window" },
  { study: "slides", series: "slide 1", view: null, window: null, slab: null, overlay: null, group: "B, own window" },
  { study: "petct", series: "PT", view: "coronal", window: null, slab: { mm: 20, projection: "mip" }, overlay: null, group: "A, own window" },
  null,
  { study: "slides", series: "slide 2", view: null, window: null, slab: null, overlay: null, group: "B, own window" },
  null,
];

// The same browser with its storage, and the page anew.
const reopen = open;

test("a protocol for a PET/CT and slides hangs from either study, and for another patient", async ({ page }) => {
  await open(page, "C", PAIR.C.petCt);
  await arrange(page, PAIR.C);
  expect(await shown(page)).toEqual(ARRANGED);

  await menu(page, "Save current layout as my protocol");
  const dialog = page.locator("#hp-save-modal");
  await expect(dialog.locator("#hp-save-name")).toHaveValue("CT/PT + SM 2x4");
  await expect(dialog.locator("#hp-save-modalities")).toHaveValue("CT, PT");
  await expect(dialog.locator("#hp-save-modalities-2")).toHaveValue("SM");
  const row = (n) => dialog.locator(`.hp-save-pane[data-pane="${n}"]`);
  await expect(row(1).locator(".hp-save-words")).toHaveText("CT; window -600/1500 HU");
  await expect(row(3).locator(".hp-save-words")).toHaveText('PT, with the word "corrected" in its description; SUV 0 to 6');
  await expect(row(7).locator(".hp-save-note")).toHaveText("2 series fit; number 2 of them is used.");
  await expect(row(6)).toContainText("Empty");
  await expect(dialog.locator(".hp-save-problem:not([hidden])")).toHaveCount(0);
  await expect(dialog.locator(".hp-save-update")).toHaveCount(0);
  if (process.env.DV_SHOT) { await page.waitForTimeout(600); await page.locator('#hp-save-modal .modal-content').screenshot({ path: process.env.DV_SHOT }); }
  // A rule that finds another series is marked while the reader looks at it.
  await row(3).locator(".hp-save-rule").selectOption("0");
  await row(3).locator(".hp-save-on").uncheck();
  await expect(row(3).locator(".hp-save-more")).toBeHidden();
  await row(3).locator(".hp-save-on").check();
  await row(3).locator(".hp-save-rule").selectOption("1");
  await dialog.locator("#hp-save-name").fill("PET/CT with pathology");
  await dialog.locator(".hp-save-ok").click();
  await expect(dialog).toHaveCount(0);

  for (const [patient, uid] of [["C", PAIR.C.petCt], ["C", PAIR.C.slides], ["D", PAIR.D.petCt], ["D", PAIR.D.slides]]) {
    await reopen(page, patient, uid);
    await expect.poll(() => shown(page), { timeout: 60000, message: `${patient} ${uid}` }).toEqual(ARRANGED);
  }
});

test("Update changes the protocol that the panes were hung by, and Save as new leaves it", async ({ page }) => {
  await open(page, "C", PAIR.C.petCt);
  await arrange(page, PAIR.C);
  await menu(page, "Save current layout as my protocol");
  const dialog = page.locator("#hp-save-modal");
  await dialog.locator("#hp-save-name").fill("Mine");
  await dialog.locator(".hp-save-ok").click();
  await expect(dialog).toHaveCount(0);
  await reopen(page, "D", PAIR.D.petCt);
  await expect.poll(() => shown(page), { timeout: 60000 }).toEqual(ARRANGED);

  await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].updateWindowLevel(50, 350));
  await menu(page, "Save current layout as my protocol");
  await expect(dialog.locator("#hp-save-name")).toHaveValue("Mine");
  await expect(dialog.locator(".hp-save-update")).toHaveText("Update Mine");
  await expect(dialog.locator(".hp-save-ok")).toHaveText("Save as new");
  // The name is taken by the one that would stay.
  await dialog.locator(".hp-save-ok").click();
  await expect(dialog.locator(".hp-name-error")).toContainText("already exists");
  await dialog.locator(".hp-save-update").click();
  await expect(dialog).toHaveCount(0);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("dv-hanging-protocols:local")));
  expect(stored.map((p) => [p.name, p.version, p.panes[0].look.window.center])).toEqual([["Mine", 2, 50]]);
  await reopen(page, "C", PAIR.C.slides);
  const changed = structuredClone(ARRANGED);
  Object.assign(changed[0].window, { center: 50, width: 350 });
  await expect.poll(() => shown(page), { timeout: 60000 }).toEqual(changed);
});

const states = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("dv-saved-states:local") || "[]"));
// A place on the screen is the same to a thousandth.
const rounded = (value) => JSON.parse(JSON.stringify(value, (key, v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v)));

test("the state of one patient comes back as it was left, from the menu and not by itself", async ({ page }) => {
  await open(page, "C", PAIR.C.petCt);
  await arrange(page, PAIR.C);
  await page.evaluate(async () => {
    const { controllers } = globalThis.DV.viewportGrid;
    globalThis.DV.viewportGrid.setLinkEnabled(false);
    controllers[0].navigateSeriesImages(7);
    await new Promise((resolve) => setTimeout(resolve, 500));
    Object.assign(controllers[0].viewerImageState, { zoom: 2.5, panX: 40, panY: -25 });
    controllers[0].applyViewerImageState();
    const { slideViewport } = controllers[6];
    slideViewport.applySlideView({ ...slideViewport.getSlideView(), centerX: 300, centerY: 500, scale: 1.5 });
    globalThis.DV.viewportGrid.setActiveIndex(3);
    globalThis.DV.viewportGrid.setLinkEnabled(true);
  });
  await menu(page, "Save the state for this patient");
  const dialog = page.locator("#hp-state-modal");
  await expect(dialog.locator("#hp-state-name")).toHaveValue("As I left it");
  await dialog.locator("#hp-state-name").fill("For the board");
  await dialog.locator(".hp-state-ok").click();
  await expect(dialog).toHaveCount(0);
  const [first] = await states(page);
  expect(first.studies.toSorted()).toEqual([PAIR.C.petCt, PAIR.C.slides]);
  expect(JSON.stringify(first)).not.toMatch(/CHARLIE|SYN-C/);
  const [ct, slide] = [0, 6].map((i) => first.screens[0].panes[i].view);
  expect([ct.sop, ct.view.zoom]).toEqual([`${PAIR.C.petCt}.2.8`, 2.5]);
  expect([slide.slide.centerX, slide.slide.centerY, slide.slide.scale]).toEqual([300, 500, 1.5]);

  for (const uid of [PAIR.C.slides, PAIR.C.petCt]) {
    await reopen(page, "C", uid);
    await expect($(page, ".viewport-pane").first()).toBeVisible();
    await expect($(page, "#protocol-select-menu")).toContainText("Saved for this patient");
    await expect($(page, ".viewport-pane")).not.toHaveCount(8);
    await menu(page, "For the board");
    await expect($(page, ".status-text, #status-text").first()).toContainText("Opened For the board", { timeout: 60000 });
    expect(await shown(page)).toEqual(ARRANGED);
    const again = await page.evaluate(async () => globalThis.DV.viewportGrid.activeIndex);
    expect(again).toBe(3);
    await menu(page, "Save the state for this patient");
    await dialog.locator("#hp-state-name").fill("For the board");
    await dialog.locator(".hp-state-ok").click();
    await expect(dialog.locator(".hp-state-error")).toContainText("already exists");
    await dialog.locator("#hp-state-name").fill("Again");
    await dialog.locator(".hp-state-ok").click();
    await expect(dialog).toHaveCount(0);
    const now = (await states(page)).find((state) => state.name === "Again");
    expect(rounded(now.screens)).toEqual(rounded(first.screens));
    expect([now.active, now.link]).toEqual([first.active, first.link]);
    await menu(page, "Manage my protocols");
    const row = page.locator("#hp-manage-modal .hp-manage-state", { hasText: "Again" });
    await row.locator(".hp-manage-delete").click();
    await row.locator(".hp-manage-delete-ok").click();
    await expect(row).toHaveCount(0);
    expect((await states(page)).map((state) => state.name)).toEqual(["For the board"]);
  }

  // Another patient has none.
  await reopen(page, "D", PAIR.D.petCt);
  await expect($(page, "#protocol-select-menu")).toContainText("Save the state for this patient");
  await expect($(page, "#protocol-select-menu")).not.toContainText("Saved for this patient");
});
