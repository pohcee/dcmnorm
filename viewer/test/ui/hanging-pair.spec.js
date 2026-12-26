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
  // What linked panes share is the reader's too.
  await page.evaluate(() => globalThis.DV.$("#link-scroll-checkbox, #link-lines-checkbox").trigger("click"));
  const links = (from = page) => from.evaluate(() => {
    const { linkCrosshair, linkScroll, linkWindowLevel, linkZoomPan, linesFromEveryPane } = globalThis.DV.viewportGrid.paneLink;
    const boxes = ["crosshair", "scroll", "windowlevel", "zoompan", "lines"].map((name) => globalThis.DV.$(`#link-${name}-checkbox`).prop("checked"));
    return { is: [linkCrosshair, linkScroll, linkWindowLevel, linkZoomPan, linesFromEveryPane], boxes };
  });
  const LINKS = [true, false, true, true, true];
  expect(await links()).toEqual({ is: LINKS, boxes: LINKS });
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
    expect(await links()).toEqual({ is: LINKS, boxes: LINKS });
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

test("a protocol goes to a DICOM file and comes back on another computer; a file of another maker says what isn't used", async ({ page }, info) => {
  await open(page, "C", PAIR.C.petCt);
  await arrange(page, PAIR.C);
  await menu(page, "Save current layout as my protocol");
  await page.locator("#hp-save-modal #hp-save-name").fill("PET/CT with pathology");
  await page.locator("#hp-save-modal .hp-save-ok").click();
  await expect(page.locator("#hp-save-modal")).toHaveCount(0);
  await menu(page, "Manage my protocols");
  const manage = page.locator("#hp-manage-modal");
  const saving = page.waitForEvent("download");
  await manage.locator(".hp-manage-export").click();
  const saved = await saving;
  expect(saved.suggestedFilename()).toBe("PET_CT with pathology.dcm");
  const file = info.outputPath("protocol.dcm");
  await saved.saveAs(file);

  // Another computer: nothing is stored there.
  await page.evaluate(() => localStorage.clear());
  await reopen(page, "D", PAIR.D.slides);
  await menu(page, "Manage my protocols");
  await expect(manage.locator(".hp-manage-row")).toHaveCount(0);
  await manage.locator(".hp-manage-file").setInputFiles(file);
  await expect(manage.locator(".hp-manage-notes")).toHaveText("Imported: PET/CT with pathology");
  // Once more, beside one with other parts and a file that is no protocol.
  const standard = await page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const { readDataset, encodeObject } = globalThis.DVObjects;
    const dataset = readDataset(bytes);
    for (const tag of Object.keys(dataset)) if (tag.startsWith("0099")) delete dataset[tag];
    dataset["00720200"].Value[0]["00720702"] = { vr: "CS", Value: ["POST_FOSSA"] };
    dataset["00720004"].Value = ["Another maker's"];
    return btoa(String.fromCharCode(...encodeObject({ kind: "x", dataset, sopInstanceUid: "2.25.9" }).bytes));
  }, require("node:fs").readFileSync(file).toString("base64"));
  await manage.locator(".hp-manage-file").setInputFiles([
    { name: "protocol.dcm", mimeType: "application/dicom", buffer: require("node:fs").readFileSync(file) },
    { name: "other.dcm", mimeType: "application/dicom", buffer: Buffer.from(standard, "base64") },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("no protocol") },
  ]);
  await expect(manage.locator(".hp-manage-error")).toHaveText("This file is not a DICOM Hanging Protocol.");
  await expect(manage.locator(".hp-manage-notes")).toContainText("Imported: PET/CT with pathology (2)");
  await expect(manage.locator(".hp-manage-notes li")).toHaveText(["Pane 1: shown without POST_FOSSA."]);
  await expect(manage.locator(".hp-manage-name")).toHaveText(["Another maker's", "PET/CT with pathology (2)", "PET/CT with pathology"]);
  await expect(manage.locator(".hp-manage-file")).toBeHidden();

  await page.evaluate(() => {
    const kept = JSON.parse(localStorage.getItem("dv-hanging-protocols:local"));
    localStorage.setItem("dv-hanging-protocols:local", JSON.stringify(kept.slice(-1)));
  });
  await reopen(page, "D", PAIR.D.slides);
  await expect.poll(() => shown(page), { timeout: 60000 }).toEqual(ARRANGED);

  // The same for a host.
  const again = await page.evaluate(async () => {
    const { session } = window.__host;
    const [kept] = globalThis.DVHangingProtocols.createStore({}).list();
    const bytes = await session.hanging.exportDicom(kept.id);
    const { protocol, notes } = await session.hanging.importDicom(bytes);
    const refused = await session.hanging.importDicom(new Uint8Array([1, 2, 3])).catch((error) => error.code);
    return { name: protocol.name, notes, refused, same: JSON.stringify(protocol.panes) === JSON.stringify(kept.panes) };
  });
  expect(again).toEqual({ name: "PET/CT with pathology (2)", notes: [], refused: "not-a-protocol", same: true });
});

test("a host's own store keeps the states of a patient, and this browser none", async ({ page }) => {
  await hostPage(page, { files });
  await page.evaluate(async (uid) => {
    const { load } = await import(window.__host.module);
    await load(document.body);
    window.kept = [];
    window.asked = [];
    const states = {
      list: async (uids) => {
        window.asked.push(uids);
        return window.kept;
      },
      save: async (state) => void window.kept.unshift({ ...state, id: "host-1" }),
      remove: async (id) => void window.kept.splice(window.kept.findIndex((s) => s.id === id), 1),
    };
    const source = globalThis.DVStudySource.wasm({ provider: await window.__host.provider("C") });
    return window.__host.open({ source, studyUid: uid, stores: { states } });
  }, PAIR.C.petCt);
  await pictures(page, await $(page, ".viewport-pane").count());
  await menu(page, "Save the state for this patient");
  await page.locator("#hp-state-modal .hp-state-ok").click();
  await expect(page.locator("#hp-state-modal")).toHaveCount(0);
  await $(page, "#btn-protocol-select button").first().click();
  await expect($(page, "#protocol-select-menu")).toContainText("As I left it");
  const told = await page.evaluate(() => ({ asked: window.asked[0], studies: window.kept[0].studies, here: localStorage.getItem("dv-saved-states:local") }));
  expect(told).toEqual({ asked: [PAIR.C.petCt], studies: [PAIR.C.petCt], here: null });
});

test("a state that is being opened gives way to the host's own layout, and a protocol changes the look of an overlay that is there", async ({ page }) => {
  await open(page, "C", PAIR.C.petCt);
  await arrange(page, PAIR.C);
  await menu(page, "Save the state for this patient");
  await page.locator("#hp-state-modal .hp-state-ok").click();
  await expect(page.locator("#hp-state-modal")).toHaveCount(0);
  const overlay = () => shown(page).then((panes) => panes[1] && panes[1].overlay);
  const colours = (colormap, opacity) => page.evaluate(({ colormap: map, opacity: part }) => {
    const pane = { study: "current", modality: "CT", view: "coronal", fuse: { modality: "PT", look: { colormap: map, opacity: part } } };
    const made = { id: `personal:${map}`, name: map, scope: "personal", version: 1, enabled: true, auto: false, match: { modalities: ["CT"] }, layout: "1x2", panes: [{ study: "current", modality: "CT" }, pane] };
    const { session } = window.__host;
    globalThis.DVHangingProtocols.createStore().save(made);
    return session.hanging.refresh().then((list) => session.layout.applyProtocol(list.find((p) => p.name === map).id)).then(() => true);
  }, { colormap, opacity });
  await colours("hot-iron", 0.4);
  await expect.poll(overlay, { timeout: 60000 }).toMatch(/^PT.* hot-iron 0.4$/);
  await colours("jet", 0.7);
  await expect.poll(overlay, { timeout: 60000 }).toMatch(/^PT.* jet 0.7$/);

  // The host lays the panes out while the state is on its way.
  await expect($(page, "#protocol-select-menu")).toContainText("As I left it");
  for (const wait of [0, 40, 150]) {
    const got = await page.evaluate(async ({ study, wait: ms }) => {
      const grid = globalThis.DV.viewportGrid;
      const series = grid.controllers[0].selectedSeries.seriesInstanceUID;
      globalThis.DV.setStatusText("");
      [...document.querySelectorAll("#protocol-select-menu a, #protocol-select-menu button")].find((el) => el.textContent.includes("As I left it")).click();
      if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
      const isDone = document.querySelector("#viewer").textContent.includes("Opened As I left it");
      await window.__host.session.layout.set({ screens: [{ screenId: "main", rows: 1, cols: 1, panes: [{ study, series }] }] });
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const isSaid = document.querySelector("#viewer").textContent.includes("Opened As I left it");
      return { isDone, panes: grid.controllers.length, mpr: grid.controllers[0].mprController.active, linked: grid.paneLink.enabled, isSaid };
    }, { study: PAIR.C.petCt, wait });
    // On a fast computer the state may be there already: then it is the host's turn as ever.
    expect(got).toEqual({ isDone: got.isDone, panes: 1, mpr: false, linked: true, isSaid: got.isDone });
    if (!wait) expect(got.isDone).toBe(false);
  }
});
