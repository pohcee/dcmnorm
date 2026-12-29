const { test, expect } = require("./fixtures");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openKind, openFolder, openSecondaryScreen } = require("./write-helpers");
// Pins what each viewport kind's toolbar shows. stack/mpr/3d/document are today's toolbar (Task 6 audit); the slide's is
// what ViewportKinds.applyToolbarKind leaves (Task 15), and so is tiles' (the phantom in a 2x2 tile grid). NEVER_USABLE controls of mpr/3d (none
// were found) are hidden too.
// Only controls of the toolbar row (ViewportKinds.TOOLBAR_CONTROLS) are audited here: the table also holds the zoom panel's
// buttons, "measure:<tool>" and "key-image", which are not toolbar elements. A control the page shows only when the open data
// allows it (ViewportKinds.DATA_DEPENDENT[kind]: MPR needs a volume, cine a multi-frame image, ...) may be absent from the fixture's
// shown set; every other control of the kind must be shown, and nothing outside the kind may be.

// The controls of the toolbar row the user can see in the owner page: rendered (no display: none from an inline style, a
// stylesheet or the hidden attribute, up the tree) and not visibility: hidden. An item of a dropdown menu (closed, so never
// rendered) counts when nothing hides it inside its menu and the menu's own toggle is rendered.
const shownControls = (page) => page.evaluate(() => DV.ViewportKinds.TOOLBAR_CONTROLS.filter((id) => {
  const el = document.getElementById(id);
  if (!el) return false;
  const menu = el.closest(".dropdown-menu");
  if (!menu) return el.checkVisibility({ visibilityProperty: true });
  for (let e = el; e && e !== menu; e = e.parentElement) if (e.hidden || e.style.display === "none") return false;
  const toggle = menu.parentElement && menu.parentElement.querySelector(":scope > [data-dv-toggle='dropdown'], :scope > .dropdown-toggle");
  return !!toggle && toggle.checkVisibility({ visibilityProperty: true });
}));

// Wide enough for every control beside the patient's details: none is in More tools (patient-bar.spec.js has that).
test.use({ viewport: { width: 1920, height: 900 } });

for (const kind of ["stack", "tiles", "mpr", "3d", "document", "slide"]) {
  test(`toolbar for a ${kind} viewport shows exactly its kind's tools`, async ({ page }) => {
    test.setTimeout(120000);
    await openKind(page, kind); // ui/write-helpers.js: opens the fixture and switches mode
    const shown = await shownControls(page);
    const { allowed, dataDependent } = await page.evaluate((k) => ({
      // The synthetic slide is RGB: no W/L group on it (ViewportKinds.controlAllowed).
      // The document is a PDF: it zooms and pans.
      allowed: [...DV.ViewportKinds.TOOLS_BY_KIND[k], ...(k === "document" ? DV.ViewportKinds.PDF_TOOLS : [])].filter((id) => DV.ViewportKinds.TOOLBAR_CONTROLS.includes(id) && DV.ViewportKinds.controlAllowed(k, id, { monochrome: k !== "slide", pdf: k === "document" })),
      dataDependent: [...(DV.ViewportKinds.DATA_DEPENDENT[k] || [])],
    }), kind);
    expect(shown.filter((id) => !allowed.includes(id)), "shown but not in the kind's set").toEqual([]);
    expect(allowed.filter((id) => !shown.includes(id) && !dataDependent.includes(id)), "in the kind's set but not shown").toEqual([]);
  });
}

test("two panes: each pane has its own kind, the document in pane 0 and the CT stack in pane 1", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "document", { panes: 2 });
  expect(await page.evaluate(() => DV.viewportGrid.controllers.length)).toBe(2);
  expect(await page.evaluate(() => DV.ViewportKinds.viewportKindOf(DV.viewportGrid.controllers[0]))).toBe("document");
  expect(await page.evaluate(() => DV.ViewportKinds.viewportKindOf(DV.viewportGrid.controllers[1]))).toBe("stack");
});

test("viewportKindOf names each kind the page opens", async ({ page }) => {
  test.setTimeout(120000);
  for (const kind of ["stack", "tiles", "mpr", "3d", "document", "slide"]) {
    await openKind(page, kind);
    expect(await page.evaluate(() => DV.ViewportKinds.viewportKindOf(DV.viewportGrid.controllers[0])), kind).toBe(kind);
  }
});

// A data-dependent control that the data would show must still stay hidden in a kind that forbids it: a multi-frame volume
// in MPR has frames, but MPR has no cine.
test("MPR of a multi-frame volume does not show cine or Save Movie", async ({ page }) => {
  test.setTimeout(120000);
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-kinds-mf-"));
  try {
    fs.writeFileSync(path.join(dir, "vol.dcm"), F.enhancedVolume(await F.loadWasm(), { frames: 12, rows: 32, cols: 32 }).bytes);
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await openFolder(page, dir);
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    const visible = (id) => page.evaluate((i) => { for (let el = document.getElementById(i); el; el = el.parentElement) if (el.style.display === "none") return false; return !!document.getElementById(i); }, id);
    await expect.poll(() => visible("multiframe-controls")).toBe(true); // the stack of this volume does show cine
    await page.evaluate(() => DV.viewportGrid.controllers[0].setMprView("coronal"));
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0].mprController.active), { timeout: 30000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => !DV.viewportGrid.controllers[0].mprController.buildingVolume), { timeout: 60000 }).toBe(true);
    expect(await visible("multiframe-controls")).toBe(false);
    expect(await visible("btn-save-movie")).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Task 15: the toolbar follows the ACTIVE pane's kind, both ways, on every screen, in the context menu and for shortcuts.
test("switching the active pane between a slide and a CT swaps the toolbar both ways", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "slide", { panes: 2 });
  await expect(page.locator("#btn-mpr-select")).toBeHidden();
  await expect(page.locator("#btn-tool-scroll")).toBeHidden();
  await expect(page.locator("#btn-tool-window-group")).toBeHidden(); // an RGB slide: no W/L
  await expect(page.locator("#btn-tool-pan")).toBeVisible();
  // only what applyToolbarKind hid is marked, and nothing outside the slide's set is shown
  const slideShown = await shownControls(page);
  expect(slideShown.filter((id) => !["btn-nav-group", "btn-info-select", "btn-show-metadata", "btn-layout-select", "btn-protocol-select", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group", "btn-tool-segment-group", "btn-transform-select", "btn-link-select"].includes(id))).toEqual([]);
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(1)); // the CT stack
  await expect(page.locator("#btn-tool-scroll")).toBeVisible();
  await expect(page.locator("#btn-tool-window-group")).toBeVisible();
  await expect(page.locator("#btn-link-select")).toBeVisible();
  expect(await page.evaluate(() => document.querySelectorAll("#patient-info-bar [data-kind-hidden]").length)).toBe(0);
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(0)); // back to the slide
  await expect(page.locator("#btn-tool-scroll")).toBeHidden();
  await expect(page.locator("#btn-link-select")).toBeVisible(); // a slide links with other slides (slide-link.spec.js)
  // the measure panel offers a slide's tools only, and so does the context menu
  const measure = await page.evaluate(() => [...document.querySelectorAll("[data-measure-tool]")].filter((b) => b.style.display !== "none").map((b) => b.getAttribute("data-measure-tool")));
  expect(measure.sort()).toEqual(["angle", "arrow", "count", "ellipse", "freehand", "length", "polygon", "rect", "text"]);
  const menuTools = await page.evaluate(() => DV.ViewportContextMenu.readState({ grid: DV.viewportGrid, controller: DV.viewportGrid.activeController }).measureTools.map((t) => t.name));
  expect(menuTools.sort()).toEqual(["angle", "arrow", "count", "ellipse", "freehand", "length", "polygon", "rect", "text"]);
  const scrollItem = await page.evaluate(() => DV.ViewportContextMenu.readState({ grid: DV.viewportGrid, controller: DV.viewportGrid.activeController }).controls.scroll.shown);
  expect(scrollItem).toBe(false);
});

test("a hidden tool's shortcut does nothing on a slide", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "slide");
  const before = await page.evaluate(() => DV.viewportGrid.activeController.viewerToolMode);
  expect(before).toBe("pan"); // a slide opens in Pan (ViewportKinds.toolFallback)
  await page.locator(".viewport-pane.active .viewport-area").click();
  // W/L presets and auto window go through selectWindowLevelPreset: count its calls.
  await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    window.__presetCalls = 0;
    const original = c.selectWindowLevelPreset.bind(c);
    c.selectWindowLevelPreset = (...args) => { window.__presetCalls += 1; return original(...args); };
    // L goes through setPaneLinkGroup: count its calls too (its one-pane guard leaves the group as it is).
    window.__linkCalls = 0;
    const link = DV.viewportGrid.setPaneLinkGroup.bind(DV.viewportGrid);
    DV.viewportGrid.setPaneLinkGroup = (...args) => { window.__linkCalls += 1; return link(...args); };
  });
  await page.keyboard.press("s"); // scroll is not a slide tool
  await page.keyboard.press("w"); // no W/L on an RGB slide
  await page.keyboard.press("o"); // Cobb is not a slide tool
  await page.keyboard.press("5"); // a W/L preset: no W/L on an RGB slide
  await page.keyboard.press("a"); // auto window: the same
  expect(await page.evaluate(() => DV.viewportGrid.activeController.viewerToolMode)).toBe(before);
  expect(await page.evaluate(() => window.__presetCalls)).toBe(0);
  await page.keyboard.press("l"); // a slide has a link group (with one pane, nothing to link with: it stays A)
  expect(await page.evaluate(() => DV.viewportGrid.paneLink.groupOf(DV.viewportGrid.activeController))).toBe("A");
  expect(await page.evaluate(() => window.__linkCalls)).toBe(1);
  await page.keyboard.press("z"); // a slide tool still works
  expect(await page.evaluate(() => DV.viewportGrid.activeController.viewerToolMode)).toBe("zoom");
  await page.keyboard.press("m");
  expect(await page.evaluate(() => DV.viewportGrid.activeController.viewerToolMode)).toBe("measure-length");
});

test("a secondary window's toolbar mirror follows the active viewport's kind", async ({ page, context }) => {
  test.setTimeout(120000);
  await openKind(page, "slide", { panes: 2 });
  const popup = await openSecondaryScreen(page, context); // ui/write-helpers.js
  try {
    await expect(popup.locator("#btn-mpr-select")).toBeHidden();
    await expect(popup.locator("#btn-tool-scroll")).toBeHidden();
    await expect(popup.locator("#btn-tool-pan")).toBeVisible();
    await page.evaluate(() => DV.viewportGrid.setActiveIndex(1)); // a CT stack pane
    await expect(popup.locator("#btn-tool-scroll")).toBeVisible();
    await expect(popup.locator("#btn-tool-window-group")).toBeVisible();
    await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
    await expect(popup.locator("#btn-tool-scroll")).toBeHidden();
  } finally {
    await page.evaluate(() => window.__dvTestMirror && window.__dvTestMirror.destroy());
    await popup.close();
  }
});

// A slide opened into a pane that is not active pans on its first drag: the press reaches the slide viewport before it
// makes the pane active, so the pane's tool must already be a slide tool.
test("a slide opened in a pane that is not active pans on the first drag", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "slide", { panes: 2 }); // pane 0 the slide (active), pane 1 a CT in Scroll
  expect(await page.evaluate(() => DV.viewportGrid.controllers[1].viewerToolMode)).toBe("scroll");
  await page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    const index = c.studyEntry.seriesList.indexOf(c.selectedSeries);
    return DV.viewportGrid.activateSeriesInPane(1, c.studyEntry.studyInstanceUID, index);
  });
  await expect.poll(() => page.evaluate(() => { const s = DV.viewportGrid.controllers[1].slideViewport; return !!(s && s.active); }), { timeout: 30000 }).toBe(true);
  expect(await page.evaluate(() => DV.viewportGrid.activeIndex)).toBe(0);
  expect(await page.evaluate(() => DV.viewportGrid.controllers[1].viewerToolMode)).toBe("pan");
  const pane = page.locator(".viewport-pane").nth(1);
  expect(await pane.locator(".viewport-area").getAttribute("data-tool-cursor")).not.toBe("scroll");
  const before = await page.evaluate(() => DV.viewportGrid.controllers[1].slideViewport.camera);
  const box = await pane.locator(".viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  const after = await page.evaluate(() => DV.viewportGrid.controllers[1].slideViewport.camera);
  expect(after.scale).toBe(before.scale);
  expect(after.centerX).toBeCloseTo(before.centerX - 100 / before.scale, 3);
});

test("maximize keeps the active slide viewport's toolbar", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "slide", { panes: 2 });
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(1));
  await expect(page.locator("#btn-tool-scroll")).toBeVisible();
  expect(await page.evaluate(() => DV.viewportGrid.toggleMaximize(DV.viewportGrid.controllers[0]))).toBe(true); // the slide pane becomes active
  await expect(page.locator("#btn-tool-scroll")).toBeHidden();
  await expect(page.locator("#btn-mpr-select")).toBeHidden();
  await expect(page.locator("#btn-tool-pan")).toBeVisible();
});

test("fit and 1:1 zoom a slide through its viewport", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "slide");
  const scale = () => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.camera.scale);
  const fit = await scale();
  await page.evaluate(() => DV.viewportGrid.activeController.setZoomToNativeMultiple(1));
  expect(await scale()).toBeCloseTo(await page.evaluate(() => 1 / window.devicePixelRatio), 6);
  await page.evaluate(() => DV.viewportGrid.activeController.setZoomToNativeMultiple(2));
  expect(await scale()).toBeCloseTo(await page.evaluate(() => 2 / window.devicePixelRatio), 6);
  await page.evaluate(() => DV.viewportGrid.activeController.fitToPane());
  expect(await scale()).toBeCloseTo(fit, 6);
});

test("a slide pane's menu offers its link group, with Reset slide alignment, also beside a CT", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "slide", { panes: 2 });
  const items = (index) => page.evaluate((i) => DV.ViewportContextMenu.buildItems(DV.ViewportContextMenu.readState({ grid: DV.viewportGrid, controller: DV.viewportGrid.controllers[i] })), index);
  const slideLink = (await items(0)).find((item) => item.id === "link");
  expect(slideLink).toBeTruthy();
  expect(slideLink.items.map((item) => item.id)).toContain("link-slide-reset");
  expect(slideLink.items.map((item) => item.id)).not.toContain("wl-linked"); // a slide links its view only
  const ctLink = (await items(1)).find((item) => item.id === "link"); // the CT stack beside it
  expect(ctLink.items.map((item) => item.id)).not.toContain("link-slide-reset");
});
