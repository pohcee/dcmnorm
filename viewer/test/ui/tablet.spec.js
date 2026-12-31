// The viewer on a tablet (docs/viewer.md "On a tablet", src/viewer/layout-state.js PhoneLayout, app/css/tablet.css):
// a finger on the sizes of an iPad mini (744 x 1133, 768 x 1024), an 11-inch (834 x 1194) and a 13-inch (1024 x 1366),
// upright and on their side, less the browser's own bars. The desktop's layout (the tools' row, the series beside the
// panes, the hanging protocol's panes) with a finger's targets; menus, dialogs and a tool's settings on the screen; the
// series list over the images upright; turning it; a Split View as narrow as a phone's is the phone's layout, live. And
// a mouse at the same sizes is the desktop as it was.
// DV_TABLET_SHOTS=<dir>: the screens are saved there too.
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

const WEBKIT = !!process.env.DV_UITEST_WEBKIT;
const BARS = 75; // the browser's own bars, in height
const SIZES = {
  "mini-upright": { width: 744, height: 1133 - BARS },
  "mini-side": { width: 1133, height: 744 - BARS },
  "mini-old-upright": { width: 768, height: 1024 - BARS },
  "mini-old-side": { width: 1024, height: 768 - BARS },
  "11-upright": { width: 834, height: 1194 - BARS },
  "11-side": { width: 1194, height: 834 - BARS },
  "13-upright": { width: 1024, height: 1366 - BARS },
  "13-side": { width: 1366, height: 1024 - BARS },
};

test.use({ viewport: SIZES["mini-upright"], hasTouch: true, isMobile: !WEBKIT, deviceScaleFactor: 1 });

// What a host with the viewer as the whole page has: viewport-fit=cover (safe areas) and the device's width.
const HEAD = '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">';

async function open(page) {
  await hostPage(page, { head: HEAD });
  await page.evaluate(() => window.__host.open());
  await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  await expect(page.locator("#viewer > .dv-viewer")).toHaveClass(/dv-touch/);
}

async function shot(page, name) {
  if (process.env.DV_TABLET_SHOTS) await page.screenshot({ path: path.join(process.env.DV_TABLET_SHOTS, `${name}${WEBKIT ? "-webkit" : ""}.png`) });
}

const tap = (locator) => locator.tap();

// The boxes of what is seen of `selector` in the viewer, in px of the window.
const boxes = (page, selector) =>
  page.evaluate((sel) => [...document.querySelectorAll(`#viewer ${sel}`)].filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden").map((el) => {
    const r = el.getBoundingClientRect();
    return { id: el.id || el.className, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }), selector);

// Every one seen of `selector` is whole on the screen (once what slides in has come).
async function expectOnScreen(page, selector) {
  const { width, height } = page.viewportSize();
  let seen = [];
  await expect(async () => {
    seen = await boxes(page, selector);
    expect(seen.length, `${selector} is seen`).toBeGreaterThan(0);
    for (const box of seen) {
      expect(box.left, `${box.id} left`).toBeGreaterThanOrEqual(-0.5);
      expect(box.top, `${box.id} top`).toBeGreaterThanOrEqual(-0.5);
      expect(box.right, `${box.id} right`).toBeLessThanOrEqual(width + 0.5);
      expect(box.bottom, `${box.id} bottom`).toBeLessThanOrEqual(height + 0.5);
    }
  }).toPass({ timeout: 5000 });
  return seen;
}

const gridBox = async (page) => (await boxes(page, ".viewport-grid"))[0];
const paneCount = (page) => page.locator("#viewer .viewport-pane").count();

// The controls on the tools' row (not in More tools, not in a menu).
const rowButtons = (page) =>
  page.evaluate(() => [...document.querySelectorAll("#viewer #patient-info-bar .btn")]
    .filter((b) => b.getClientRects().length && !b.closest("[data-tb-over], .dropdown-menu, #toolbar-more-panel"))
    .map((b) => { const r = b.getBoundingClientRect(); return { id: b.id || b.parentElement.id || b.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }));

for (const [name, size] of Object.entries(SIZES)) {
  test(`${name}: the desktop's layout with a finger's targets, nothing off the screen or cut`, async ({ page }) => {
    await page.setViewportSize(size);
    await open(page);
    const root = page.locator("#viewer > .dv-viewer");
    await expect(root).not.toHaveClass(/dv-phone/);
    const narrow = size.width < 900;
    await (narrow ? expect(root).toHaveClass(/dv-touch-narrow/) : expect(root).not.toHaveClass(/dv-touch-narrow/));
    await shot(page, `tablet-${name}`);
    // The hanging protocol's panes (the study and its prior), side by side.
    expect(await paneCount(page)).toBe(2);
    const panes = await boxes(page, ".viewport-pane");
    expect(panes[1].left).toBeGreaterThanOrEqual(panes[0].right - 1);
    await expectOnScreen(page, "#patient-info-bar, #dv-statusbar, .viewport-grid, .navbar");
    // The series list: beside the images when there is room, else (upright) behind its toggle.
    const series = page.locator("#viewer .viewer-card-series");
    if (narrow) await expect(series).toBeHidden();
    else {
      await expect(series).toBeVisible();
      const [card] = await boxes(page, ".viewer-card-series");
      expect(card.width).toBeGreaterThanOrEqual(200);
      for (const tab of await boxes(page, ".sidebar-tabs .btn")) {
        expect(tab.height).toBeGreaterThanOrEqual(40);
        // Its name whole.
        expect(await page.locator(`#viewer #${tab.id}`).evaluate((el) => el.scrollWidth <= el.clientWidth + 1), tab.id).toBe(true);
      }
    }
    const grid = await gridBox(page);
    expect(grid.width * grid.height, "the images' share").toBeGreaterThanOrEqual(0.55 * size.width * size.height);
    // Every target on the row: a finger's, and none over another.
    const row = await rowButtons(page);
    expect(row.map((b) => b.id)).toEqual(expect.arrayContaining(["dv-side-toggle", "btn-tool-scroll", "btn-tool-window", "btn-toolbar-more"]));
    for (const b of row) {
      expect(b.height, `${b.id} height`).toBeGreaterThanOrEqual(40);
      expect(b.width, `${b.id} width`).toBeGreaterThanOrEqual(40);
    }
    for (const a of row) for (const b of row) {
      if (a === b) continue;
      const overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
      expect(overlap, `${a.id} over ${b.id}`).toBe(false);
    }
    // The top bar's buttons and a pane's buttons.
    for (const b of await boxes(page, ".local-topbar .btn")) expect(b.height, b.id).toBeGreaterThanOrEqual(40);
    for (const b of await boxes(page, ".viewport-hud-top-right .hud-key")) expect(b.width).toBeGreaterThanOrEqual(40);
    // The patient's name and ID are whole; nothing on the row is cut.
    await expect(page.locator("#viewer [data-meta=name] .meta-value")).toHaveText("SYNTHETIC^ALPHA");
    expect(await page.locator("#viewer #patient-info-meta").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });
}

test("upright: the series list opens over the images, which keep their size; a choice, a tap beside it or Escape closes it", async ({ page }) => {
  await open(page);
  const toggle = page.locator("#viewer #dv-side-toggle");
  const card = page.locator("#viewer .viewer-card-series");
  const before = await gridBox(page);
  await expect(card).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await tap(toggle);
  await expect(card).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expectOnScreen(page, ".viewer-card-series");
  expect(await gridBox(page)).toEqual(before);
  await shot(page, "tablet-series-over");
  // A series chosen: in the active pane, and the list goes.
  const other = page.locator("#viewer .thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 2$/ }) }).first();
  await tap(other);
  await expect(card).toBeHidden();
  await expect(page.locator("#viewer .viewport-pane.active .hud-title")).toHaveText("Series 2", { timeout: 30000 });
  // A tap beside it.
  await tap(toggle);
  await expect(card).toBeVisible();
  const { width, height } = page.viewportSize();
  await page.touchscreen.tap(width - 20, height / 2);
  await expect(card).toBeHidden();
  // Escape.
  await tap(toggle);
  await expect(card).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  // The name of a row in the list of findings and documents is a choice too; holding it, for the whole name, is none.
  const document_ = page.locator("#viewer .ol-row[data-object-kind='document']").first();
  await tap(toggle);
  await tap(page.locator("#viewer .ol-head").first());
  await expect(document_).toBeVisible();
  await document_.locator(".ol-open").evaluate(async (el) => {
    const to = { bubbles: true, cancelable: true, pointerType: "touch" };
    el.dispatchEvent(new PointerEvent("pointerdown", to));
    await new Promise((done) => setTimeout(done, 700));
    el.dispatchEvent(new PointerEvent("pointerup", to));
    el.click();
  });
  await expect(page.locator("#viewer .ol-tip")).toHaveCount(1);
  await page.waitForTimeout(200);
  await expect(card).toBeVisible();
  await tap(document_.locator(".ol-open"));
  await expect(card).toBeHidden();
});

test("on its side the series list is a column, which the toggle folds and brings back; turning keeps the panes", async ({ page }) => {
  await page.setViewportSize(SIZES["11-side"]);
  await open(page);
  const toggle = page.locator("#viewer #dv-side-toggle");
  const card = page.locator("#viewer .viewer-card-series");
  await expect(card).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const beside = await gridBox(page);
  await tap(toggle);
  await expect(card).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.poll(async () => (await gridBox(page)).width).toBeGreaterThan(beside.width + 150);
  await shot(page, "tablet-folded");
  await tap(toggle);
  await expect(card).toBeVisible();
  await expect.poll(async () => (await gridBox(page)).width).toBeCloseTo(beside.width, 0);
  // The second pane active, its image moved on; turned upright and back: the same.
  await tap(page.locator("#viewer .viewport-pane").nth(1));
  await page.keyboard.press("ArrowDown");
  const state = () => page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    return { active: DV.viewportGrid.activeIndex, panes: DV.viewportGrid.controllers.length, series: c.selectedSeries.seriesInstanceUID, title: c.$root.find(".hud-subtitle").text() };
  });
  const was = await state();
  await page.setViewportSize(SIZES["11-upright"]);
  await expect(page.locator("#viewer > .dv-viewer")).toHaveClass(/dv-touch-narrow/);
  await expect(card).toBeHidden();
  expect(await state()).toEqual(was);
  await page.setViewportSize(SIZES["11-side"]);
  await expect(page.locator("#viewer > .dv-viewer")).not.toHaveClass(/dv-touch-narrow/);
  await expect(card).toBeVisible();
  expect(await state()).toEqual(was);
});

test("More tools, the menus, the pane's menu and its submenus, a tool's settings: a finger's rows, on the screen", async ({ page }) => {
  await open(page);
  // More tools.
  await tap(page.locator("#viewer #btn-toolbar-more"));
  await expect(page.locator("#viewer #toolbar-more-panel")).toBeVisible();
  await shot(page, "tablet-more-tools");
  const entries = await boxes(page, "#patient-info-bar[data-tb-more-open] [data-tb-over] > .btn, #patient-info-bar[data-tb-more-open] .btn[data-tb-over]");
  expect(entries.length).toBeGreaterThan(3);
  for (const e of entries) expect(e.height, e.id).toBeGreaterThanOrEqual(40);
  // The steppers keep one row.
  const steps = await boxes(page, "#btn-nav-group[data-tb-over] > .btn");
  if (steps.length) expect(new Set(steps.map((s) => Math.round(s.top))).size).toBe(1);
  await tap(page.locator("#viewer #btn-toolbar-more"));
  await expect(page.locator("#viewer #toolbar-more-panel")).toBeHidden();
  // Layout.
  await tap(page.locator("#viewer #btn-layout-select > .btn"));
  await expect(page.locator("#viewer #layout-select-menu")).toBeVisible();
  for (const row of await expectOnScreen(page, "#layout-select-menu > li > a")) expect(row.height).toBeGreaterThanOrEqual(44);
  await shot(page, "tablet-layout-menu");
  // A tap beside it closes it (Bootstrap's backdrop on a touch screen).
  await page.touchscreen.tap(page.viewportSize().width / 2, page.viewportSize().height - 80);
  await expect(page.locator("#viewer #layout-select-menu")).toBeHidden();
  // The pane's menu near the screen's corner (a long press is touch.spec.js's; it makes the same contextmenu).
  const pane = await page.locator("#viewer .viewport-pane").nth(1).boundingBox();
  await page.mouse.click(pane.x + pane.width - 30, pane.y + pane.height - 60, { button: "right" });
  const menu = page.locator("#viewer .vp-ctx-menu:not(.vp-ctx-submenu)");
  await expect(menu).toBeVisible();
  await expectOnScreen(page, ".vp-ctx-menu");
  for (const row of await boxes(page, ".vp-ctx-menu .vp-ctx-item")) expect(row.height).toBeGreaterThanOrEqual(44);
  // No row is drawn chosen before a finger chooses one.
  expect(await page.evaluate(() => !!document.activeElement.closest(".vp-ctx-item"))).toBe(false);
  await tap(menu.locator(".vp-ctx-item", { hasText: "Transform" }));
  const sub = page.locator("#viewer .vp-ctx-submenu");
  await expect(sub).toBeVisible();
  await expect(menu).toBeVisible(); // beside it, as on a desktop
  await expectOnScreen(page, ".vp-ctx-menu");
  await shot(page, "tablet-pane-submenu");
  await tap(sub.locator(".vp-ctx-item", { hasText: "Flip horizontal" }));
  await expect(page.locator("#viewer .vp-ctx-menu")).toHaveCount(0);
  // W/L's settings, from its chevron.
  await tap(page.locator("#viewer #btn-tool-window-toggle"));
  await expect(page.locator("#viewer #windowlevel-tool-panel")).toBeVisible();
  await expectOnScreen(page, "#viewer-tool-settings");
  for (const b of await boxes(page, "#windowlevel-tool-panel .btn, #windowlevel-tool-panel select")) expect(b.height, b.id).toBeGreaterThanOrEqual(40);
  await shot(page, "tablet-wl-settings");
});

test("dialogs fit the screen, with a finger's buttons and 16 px fields", async ({ page }) => {
  await page.setViewportSize(SIZES["mini-old-side"]);
  await open(page);
  const more = page.locator("#viewer #btn-toolbar-more");
  const protocol = page.locator("#viewer #btn-protocol-select > .btn");
  if (!(await protocol.isVisible())) {
    await tap(more);
    await page.evaluate(() => DV.toolbarOverflow._show(document.getElementById("btn-protocol-select")));
  }
  await tap(protocol);
  await tap(page.locator('#viewer #protocol-select-menu a[data-action="save"]'));
  const dialog = page.locator("#viewer .modal.in .modal-content");
  await expect(dialog).toBeVisible();
  // At rest: a box read while the dialog slides in can be a rounding error off its size.
  await dialog.evaluate((el) => Promise.all(el.closest(".modal").getAnimations({ subtree: true }).map((a) => a.finished.catch(() => {}))));
  await expectOnScreen(page, ".modal.in .modal-content");
  for (const b of await boxes(page, ".modal.in .modal-footer .btn")) expect(Math.round(b.height)).toBeGreaterThanOrEqual(44);
  for (const size of await page.locator("#viewer .modal.in").locator("input:not([type=checkbox]):not([type=radio]), select, textarea").evaluateAll((all) => all.map((el) => getComputedStyle(el).fontSize))) expect(size).toBe("16px");
  await shot(page, "tablet-dialog");
  await page.setViewportSize(SIZES["mini-upright"]);
  await expectOnScreen(page, ".modal.in .modal-content");
});

test("Diagnostics is seen where the series list has no column", async ({ page }) => {
  await open(page);
  await page.evaluate(() => DV.diagnostics.toggle(true));
  const [panel] = await expectOnScreen(page, ".diagnostics-panel");
  expect(panel.width).toBeGreaterThan(300);
  expect(panel.height).toBeGreaterThan(60);
  // Under the images, not over them.
  const [grid] = await expectOnScreen(page, ".viewport-grid");
  expect(grid.bottom).toBeLessThanOrEqual(panel.top + 1);
  await shot(page, "tablet-diagnostics");
});

test("a Split View as narrow as a phone's is the phone's layout, live, and back", async ({ page }) => {
  await page.setViewportSize(SIZES["mini-side"]);
  await open(page);
  const root = page.locator("#viewer > .dv-viewer");
  const series = () => page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.seriesInstanceUID);
  const was = await series();
  for (const width of [507, 320]) {
    await page.setViewportSize({ width, height: SIZES["mini-side"].height });
    await expect(root).toHaveClass(/dv-phone/);
    await expect(root).not.toHaveClass(/dv-touch/);
    await expectOnScreen(page, "#dv-phone-top, #patient-info-bar, .viewport-grid");
    expect(await series()).toBe(was);
    await shot(page, `tablet-split-${width}`);
  }
  await page.setViewportSize(SIZES["mini-side"]);
  await expect(root).toHaveClass(/dv-touch/);
  await expect(root).not.toHaveClass(/dv-phone/);
  await expectOnScreen(page, ".navbar, #patient-info-bar, .viewport-grid");
  await expect(page.locator("#viewer [data-meta=name] .meta-value")).toHaveText("SYNTHETIC^ALPHA");
  expect(await series()).toBe(was);
});

test("the open screen fits a tablet, with a finger's buttons", async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await expect(page.locator("#local-start")).toBeVisible();
  await expect(page.locator("#viewer > .dv-viewer")).toHaveClass(/dv-touch/);
  await expectOnScreen(page, "#local-btn-folder, #local-btn-files, .local-start-card h1");
  for (const box of await boxes(page, "#local-btn-folder, #local-btn-files")) expect(box.height).toBeGreaterThanOrEqual(44);
  await shot(page, "tablet-open-screen");
});

test.describe("with a mouse", () => {
  test.use({ hasTouch: false, isMobile: false });
  for (const name of ["mini-upright", "13-side"]) {
    test(`${name}: the desktop as it was`, async ({ page }) => {
      await page.setViewportSize(SIZES[name]);
      await hostPage(page);
      await page.evaluate(() => window.__host.open());
      await expectImage(page);
      const root = page.locator("#viewer > .dv-viewer");
      await expect(root).not.toHaveClass(/dv-touch|dv-phone/);
      await expect(page.locator("#viewer #dv-side-toggle")).toBeHidden();
      // Upright the series are above the images, as on any narrow desktop; the row's buttons are the desktop's 36 px.
      const [card] = await boxes(page, ".viewer-card-series");
      const grid = await gridBox(page);
      if (name === "mini-upright") expect(card.bottom).toBeLessThanOrEqual(grid.top + 1);
      else expect(card.right).toBeLessThanOrEqual(grid.left + 1);
      for (const b of await rowButtons(page)) expect(b.height, b.id).toBeLessThan(40);
    });
  }
});
