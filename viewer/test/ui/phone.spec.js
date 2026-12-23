// The viewer on a phone (docs/viewer.md "On a phone", src/viewer/layout-state.js PhoneLayout, app/css/phone.css): an
// iPhone's screen with a finger, upright (393 x 659) and on its side (734 x 343). The images' share, the two rows and
// their targets, the series list as an overlay, every tool reachable, menus, submenus and dialogs as sheets within the
// screen, one pane at first, turning the phone, 16 px fields. And no phone with a mouse, however small the viewer.
// DV_PHONE_SHOTS=<dir>: the screens are saved there too.
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

const UPRIGHT = { width: 393, height: 659 };
const SIDE = { width: 734, height: 343 };
const WEBKIT = !!process.env.DV_UITEST_WEBKIT;

test.use({ viewport: UPRIGHT, hasTouch: true, isMobile: !WEBKIT, deviceScaleFactor: 2 });

// What a host with the viewer as the whole page has: viewport-fit=cover (safe areas) and the device's width.
const HEAD = '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">';

async function open(page) {
  await hostPage(page, { head: HEAD });
  await page.evaluate(() => window.__host.open());
  await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  await expect(page.locator("#viewer > .dv-viewer")).toHaveClass(/dv-phone/);
}

async function shot(page, name) {
  if (process.env.DV_PHONE_SHOTS) await page.screenshot({ path: path.join(process.env.DV_PHONE_SHOTS, `${name}${WEBKIT ? "-webkit" : ""}.png`) });
}

// A tap: WebKit's own, else Chromium's touch tap.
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

// The images' share of the viewer.
const imageShare = (page) =>
  page.evaluate(() => {
    const grid = document.querySelector("#viewer .viewport-grid").getBoundingClientRect();
    const root = document.querySelector("#viewer > .dv-viewer").getBoundingClientRect();
    return (grid.width * grid.height) / (root.width * root.height);
  });

const ROW_TOOLS = ["#btn-tool-scroll", "#btn-tool-window", "#btn-tool-zoom", "#btn-tool-pan", "#btn-tool-measure", "#btn-layout-select > .btn", "#btn-toolbar-more"];

for (const [name, size, share] of [["upright", UPRIGHT, 0.7], ["on its side", SIDE, 0.6]]) {
  test(`${name}: the images take most of the screen, two rows of large targets, nothing off it`, async ({ page }) => {
    await page.setViewportSize(size);
    await open(page);
    await shot(page, `phone-${name === "upright" ? "portrait" : "landscape"}`);
    expect(await imageShare(page)).toBeGreaterThanOrEqual(share);
    await expectOnScreen(page, "#dv-phone-top, #patient-info-bar, #dv-statusbar, .viewport-grid");
    // The top row: Series, the name, Save, the menu. The tools' row: the seven tools, nothing else.
    for (const selector of ["#dv-phone-series", "#dv-phone-name", "#dv-btn-save", "#dv-phone-more", ...ROW_TOOLS]) {
      const [box] = await expectOnScreen(page, selector);
      expect(box.height, `${selector} height`).toBeGreaterThanOrEqual(40);
      expect(box.width, `${selector} width`).toBeGreaterThanOrEqual(40);
    }
    const onRow = await page.evaluate(() =>
      [...document.querySelectorAll("#patient-info-bar .btn")].filter((b) => b.getClientRects().length && !b.closest("[data-tb-over], .dropdown-menu")).map((b) => b.id || b.parentElement.id));
    expect(onRow.sort()).toEqual(["btn-layout-select", "btn-toolbar-more", "btn-tool-measure", "btn-tool-pan", "btn-tool-scroll", "btn-tool-window", "btn-tool-zoom"].sort());
    // Nothing of the patient line is "undefined"; the name is there, cut if need be.
    await expect(page.locator("#dv-phone-name")).toContainText("SYNTHETIC");
    await expect(page.locator("#viewer")).not.toContainText("undefined");
  });
}

test("the series list: closed at first, an overlay that a choice or a tap beside it closes", async ({ page }) => {
  await open(page);
  const card = page.locator("#viewer .viewer-card-series");
  await expect(card).toBeHidden();
  await tap(page.locator("#dv-phone-series"));
  await expect(card).toBeVisible();
  await expect(page.locator("#dv-phone-series")).toHaveAttribute("aria-expanded", "true");
  await expect.poll(async () => (await card.boundingBox()).x).toBeGreaterThanOrEqual(0);
  await expectOnScreen(page, ".viewer-card-series");
  await shot(page, "phone-series");
  // A series chosen: it is in the pane, and the list is gone.
  const other = page.locator("#viewer .thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 1$/ }) }).first();
  await tap(other);
  await expect(card).toBeHidden();
  await expect(page.locator("#viewer .viewport-pane.active .hud-title")).toHaveText("Series 1", { timeout: 30000 });
  // A tap beside it.
  await tap(page.locator("#dv-phone-series"));
  await expect(card).toBeVisible();
  await page.touchscreen.tap(UPRIGHT.width - 15, UPRIGHT.height / 2);
  await expect(card).toBeHidden();
});

test("every tool is reachable: the row, and More tools as a sheet over the images", async ({ page }) => {
  await open(page);
  await tap(page.locator("#btn-toolbar-more"));
  await expect(page.locator("#toolbar-more-panel")).toBeVisible();
  await shot(page, "phone-more-tools");
  const moved = await page.evaluate(() => [...document.querySelectorAll("#patient-info-bar [data-tb-over]")].map((el) => el.id));
  for (const id of ["btn-transform-select", "btn-info-select", "btn-link-select", "btn-protocol-select", "btn-save-image"]) expect(moved).toContain(id);
  // Each entry scrolled to is whole on the screen, and a tap there reaches it.
  for (const id of moved) {
    const at = await page.evaluate((which) => {
      const el = document.getElementById(which);
      DV.toolbarOverflow._show(el);
      const r = el.getBoundingClientRect();
      const x = r.left + Math.min(r.width / 2, 30);
      const y = r.top + r.height / 2;
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, hit: el.contains(document.elementFromPoint(x, y)) };
    }, id);
    expect(at.top, id).toBeGreaterThanOrEqual(0);
    expect(at.bottom, id).toBeLessThanOrEqual(UPRIGHT.height);
    expect(at.right, id).toBeLessThanOrEqual(UPRIGHT.width);
    expect(at.hit, `${id} under a finger`).toBe(true);
  }
  // A dropdown in it (Transform) is a sheet within the screen.
  await page.evaluate(() => DV.toolbarOverflow._show(document.getElementById("btn-transform-select")));
  await tap(page.locator("#btn-transform-select > .btn"));
  await expect(page.locator("#transform-select-menu")).toBeVisible();
  await expectOnScreen(page, "#transform-select-menu");
  await tap(page.locator("#btn-transform-rotate-cw"));
  await expect(page.locator("#toolbar-more-panel")).toBeHidden();
  // A tap on the tool in use opens its settings: W/L.
  await tap(page.locator("#btn-tool-window"));
  await expect(page.locator("#btn-tool-window")).toHaveClass(/active/);
  await tap(page.locator("#btn-tool-window"));
  await expect(page.locator("#windowlevel-tool-panel")).toBeVisible();
  await expectOnScreen(page, "#viewer-tool-settings");
  await shot(page, "phone-wl-settings");
  await tap(page.locator("#btn-tool-window"));
  await expect(page.locator("#windowlevel-tool-panel")).toBeHidden();
  // The measuring tools.
  await tap(page.locator("#btn-tool-measure"));
  await tap(page.locator("#btn-tool-measure"));
  await expect(page.locator("#measure-tool-panel")).toBeVisible();
  await expectOnScreen(page, "#viewer-tool-settings");
  await shot(page, "phone-measure-settings");
});

test("menus and submenus open by a tap, as sheets within the screen", async ({ page }) => {
  await open(page);
  // Layout.
  await tap(page.locator("#btn-layout-select > .btn"));
  await expect(page.locator("#layout-select-menu")).toBeVisible();
  const rows = await expectOnScreen(page, "#layout-select-menu > li > a");
  for (const row of rows) expect(row.height).toBeGreaterThanOrEqual(44);
  await shot(page, "phone-layout-menu");
  await page.keyboard.press("Escape");
  // The pane's menu (a long press is the touch input's; its event is the same contextmenu).
  const pane = await page.locator("#viewer .viewport-pane").first().boundingBox();
  await page.locator("#viewer .viewport-pane .viewport-area").first().dispatchEvent("contextmenu", { clientX: pane.x + pane.width / 2, clientY: pane.y + pane.height / 2, button: 2, bubbles: true });
  const menu = page.locator("#viewer .vp-ctx-menu:not(.vp-ctx-submenu)");
  await expect(menu).toBeVisible();
  await expectOnScreen(page, ".vp-ctx-menu");
  await shot(page, "phone-pane-menu");
  for (const row of await boxes(page, ".vp-ctx-menu .vp-ctx-item")) expect(row.height).toBeGreaterThanOrEqual(44);
  await tap(menu.locator(".vp-ctx-item", { hasText: "Transform" }));
  const sub = page.locator("#viewer .vp-ctx-submenu");
  await expect(sub).toBeVisible();
  await expectOnScreen(page, ".vp-ctx-submenu");
  await shot(page, "phone-pane-submenu");
  // In the menu's place, with a row back.
  await tap(sub.locator(".vp-ctx-back"));
  await expect(sub).toHaveCount(0);
  await expect(menu).toBeVisible();
  await tap(menu.locator(".vp-ctx-item", { hasText: "Transform" }));
  await tap(page.locator("#viewer .vp-ctx-submenu .vp-ctx-item", { hasText: "Flip horizontal" }));
  await expect(page.locator("#viewer .vp-ctx-menu")).toHaveCount(0);
});

test("one pane at first, whatever the protocol says; a chosen 2 x 1; turning the phone keeps it all", async ({ page }) => {
  await open(page);
  // The study and its prior would be side by side on a desktop.
  await expect(page.locator("#viewer .viewport-pane")).toHaveCount(1);
  expect(await page.evaluate(() => window.__host.session.layout.get().screens[0])).toMatchObject({ rows: 1, cols: 1 });
  await tap(page.locator("#btn-layout-select > .btn"));
  await tap(page.locator('#layout-select-menu a[data-layout="1x2"]'));
  await expect(page.locator("#viewer .viewport-pane")).toHaveCount(2);
  const panes = () => page.locator("#viewer .viewport-pane").evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON()));
  // Upright: one above the other.
  let [a, b] = await panes();
  expect(b.top).toBeGreaterThanOrEqual(a.bottom - 1);
  expect(Math.abs(a.left - b.left)).toBeLessThan(2);
  await expect(page.locator("#viewer .viewport-pane").nth(1)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  // A key image and the image shown, in the second pane.
  await tap(page.locator("#viewer .viewport-pane").nth(1));
  await page.keyboard.press("ArrowDown");
  const before = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    return { index: DV.viewportGrid.activeIndex, series: c.selectedSeries.seriesInstanceUID, image: c.currentImageIndex ?? null, title: c.$root.find(".hud-subtitle").text() };
  });
  await shot(page, "phone-two-panes");
  // On its side: beside each other, the same panes, the same images.
  await page.setViewportSize(SIDE);
  await expect(page.locator("#viewer > .dv-viewer")).toHaveClass(/dv-phone-land/);
  await expect.poll(async () => {
    [a, b] = await panes();
    return b.left >= a.right - 1 && Math.abs(a.top - b.top) < 2;
  }).toBe(true);
  const after = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    return { index: DV.viewportGrid.activeIndex, series: c.selectedSeries.seriesInstanceUID, image: c.currentImageIndex ?? null, title: c.$root.find(".hud-subtitle").text() };
  });
  expect(after).toEqual(before);
  await expect(page.locator("#viewer .viewport-pane")).toHaveCount(2);
  expect(await imageShare(page)).toBeGreaterThanOrEqual(0.6);
  await shot(page, "phone-two-panes-landscape");
  // And back.
  await page.setViewportSize(UPRIGHT);
  await expect(page.locator("#viewer > .dv-viewer")).not.toHaveClass(/dv-phone-land/);
  await expect(page.locator("#viewer .viewport-pane")).toHaveCount(2);
});

test("dialogs and the menus of the top row fit the screen; fields have 16 px text", async ({ page }) => {
  await open(page);
  // The patient's details.
  await tap(page.locator("#dv-phone-name"));
  await expect(page.locator("#dv-phone-details")).toBeVisible();
  await expect(page.locator("#dv-phone-details")).toContainText("SYN-A");
  await expectOnScreen(page, "#dv-phone-details");
  await shot(page, "phone-details");
  await tap(page.locator("#dv-phone-name"));
  await expect(page.locator("#dv-phone-details")).toBeHidden();
  // The menu: Help, Open...
  await tap(page.locator("#dv-phone-more"));
  await expect(page.locator("#dv-phone-sheet")).toBeVisible();
  await expect(page.locator("#dv-phone-sheet #local-help-link")).toBeVisible();
  await expectOnScreen(page, "#dv-phone-sheet");
  await shot(page, "phone-menu");
  await page.touchscreen.tap(30, UPRIGHT.height / 2);
  await expect(page.locator("#dv-phone-sheet")).toBeHidden();
  // Save's menu, and the name it asks for: a dialog within the screen, its field at 16 px.
  await tap(page.locator("#dv-save-toggle"));
  await expect(page.locator("#dv-save-menu")).toBeVisible();
  await expectOnScreen(page, "#dv-save-menu");
  await tap(page.locator("#dv-save-name"));
  await expect(page.locator("#dv-identity-modal .modal-content")).toBeVisible();
  await expectOnScreen(page, "#dv-identity-modal .modal-content");
  expect(await page.locator("#dv-identity-name").evaluate((el) => getComputedStyle(el).fontSize)).toBe("16px");
  await shot(page, "phone-save-name");
  await tap(page.locator("#dv-identity-cancel"));
  await expect(page.locator("#dv-identity-modal .modal-content")).toBeHidden();
  // Info > Metadata.
  await tap(page.locator("#btn-toolbar-more"));
  await page.evaluate(() => DV.toolbarOverflow._show(document.getElementById("btn-info-select")));
  await tap(page.locator("#btn-info-select > .btn"));
  await tap(page.locator("#btn-show-metadata"));
  await expect(page.locator("#instance-metadata-modal .modal-content")).toBeVisible();
  await expectOnScreen(page, "#instance-metadata-modal .modal-content");
  await shot(page, "phone-metadata");
  await tap(page.locator("#instance-metadata-modal .modal-footer .btn", { hasText: "Close" }));
  // Save as a protocol (the Protocol menu's Save...).
  await tap(page.locator("#btn-toolbar-more"));
  await page.evaluate(() => DV.toolbarOverflow._show(document.getElementById("btn-protocol-select")));
  await tap(page.locator("#btn-protocol-select > .btn"));
  await tap(page.locator('#protocol-select-menu a[data-action="save"]'));
  const dialog = page.locator("#viewer .modal.in .modal-content");
  await expect(dialog).toBeVisible();
  await expectOnScreen(page, ".modal.in .modal-content");
  for (const size of await page.locator("#viewer .modal.in").locator("input:not([type=checkbox]):not([type=radio]), select, textarea").evaluateAll((all) => all.map((el) => getComputedStyle(el).fontSize))) expect(size).toBe("16px");
  await shot(page, "phone-save-protocol");
  // On its side too.
  await page.setViewportSize(SIDE);
  await expectOnScreen(page, ".modal.in .modal-content");
  await shot(page, "phone-save-protocol-landscape");
});

test("the patient line: the ID, with its label, without a name; open details follow a correction", async ({ page }) => {
  await open(page);
  const metadata = (change) => page.evaluate((c) => {
    const entry = DV.studyStore.getEntry(DV.viewportGrid.activeController.studyEntry.studyInstanceUID);
    Object.assign(entry.metadata, c);
    DV.studyViews.tell("reread", { studyUid: entry.studyInstanceUID, sops: new Set(), entry, metadata: true, grid: DV.viewportGrid, seriesPanel: { refreshArrived() {} }, studyStore: DV.studyStore });
  }, change);
  await tap(page.locator("#dv-phone-name"));
  await expect(page.locator("#dv-phone-details")).toContainText("SYN-A");
  await metadata({ PatientID: "SYN-CORRECTED" });
  await expect(page.locator("#dv-phone-details")).toContainText("SYN-CORRECTED");
  await tap(page.locator("#dv-phone-name"));
  await expect(page.locator("#dv-phone-name [data-meta=id]")).toBeHidden();
  await metadata({ PatientName: "" });
  await expect(page.locator("#dv-phone-name [data-meta=id]")).toBeVisible();
  await expect(page.locator("#dv-phone-name [data-meta=id]")).toHaveText("ID:SYN-CORRECTED");
  await expect(page.locator("#dv-phone-name .meta-item:visible")).toHaveCount(1);
  await shot(page, "phone-no-name");
});

test("a host's buttons in the status row are whole and a finger's height, and the images give way for them", async ({ page }) => {
  await open(page);
  const before = await boxes(page, ".viewport-grid");
  await page.evaluate(() => {
    const button = Object.assign(document.createElement("button"), { type: "button", textContent: "List", id: "host-list" });
    document.querySelector("#viewer #dv-status-slot").append(button);
  });
  for (const size of [UPRIGHT, SIDE]) {
    await page.setViewportSize(size);
    // The layout follows the viewer's size on its next frames (a ResizeObserver): what is measured is the one turned.
    const root = page.locator("#viewer > .dv-viewer");
    await (size === SIDE ? expect(root).toHaveClass(/dv-phone-land/) : expect(root).not.toHaveClass(/dv-phone-land/));
    await expect(async () => {
      const [row] = await expectOnScreen(page, "#dv-statusbar");
      const [button] = await expectOnScreen(page, "#host-list");
      expect(button.height).toBeGreaterThanOrEqual(32);
      expect(button.top).toBeGreaterThanOrEqual(row.top - 0.5);
      expect(button.bottom).toBeLessThanOrEqual(row.bottom + 0.5);
      const [grid] = await boxes(page, ".viewport-grid");
      expect(grid.bottom).toBeLessThanOrEqual(row.top + 1);
      if (size === UPRIGHT) expect(grid.height).toBeLessThan(before[0].height);
    }).toPass({ timeout: 5000 });
  }
});

test("the open screen fits a phone", async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await expect(page.locator("#local-start")).toBeVisible();
  await expect(page.locator("#viewer > .dv-viewer")).toHaveClass(/dv-phone/);
  await expectOnScreen(page, "#local-btn-folder, #local-btn-files, .local-start-card h1");
  for (const box of await boxes(page, "#local-btn-folder, #local-btn-files")) expect(box.height).toBeGreaterThanOrEqual(40);
  await shot(page, "phone-open-screen");
});

test.describe("with a mouse", () => {
  test.use({ hasTouch: false, isMobile: false, viewport: UPRIGHT });
  test("a small viewer is no phone: its layout is the desktop's", async ({ page }) => {
    await hostPage(page);
    await page.evaluate(() => window.__host.open());
    await expectImage(page);
    await expect(page.locator("#viewer > .dv-viewer")).not.toHaveClass(/dv-phone/);
    await expect(page.locator("#dv-phone-top")).toBeHidden();
    await expect(page.locator("#viewer #patient-info-bar #patient-info-meta")).toBeVisible();
    await expect(page.locator("#viewer .viewport-pane")).toHaveCount(2);
  });
});
