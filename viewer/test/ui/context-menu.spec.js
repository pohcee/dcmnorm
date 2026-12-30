const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// What closes the menu of a pane: a scroll that moves the pane away from under it, and no other.

const FIRST = "1.2.826.0.1.3680043.10.1512.1";
const menu = (page) => page.locator("#viewer .vp-ctx-menu").first();

// Two panes: the first series in the active one, the last in the other, in a sidebar that is too short for both.
async function open(page, host) {
  await page.setViewportSize({ width: 1440, height: 420 });
  await hostPage(page, host);
  await page.evaluate((studyUid) => window.__host.open({ studyUid }), FIRST);
  await expectImage(page);
  await page.evaluate(async (study) => {
    const { viewportGrid: grid, studyStore } = globalThis.DV;
    grid.setLayout("1x2");
    const last = studyStore.getEntry(study).seriesList.findIndex((s) => s.seriesInstanceUID.endsWith(".6"));
    await grid.activateSeriesInPane(1, study, last);
    await grid.activateSeriesInPane(0, study, 0);
    grid.setActiveIndex(0);
  }, FIRST);
  await expect(page.locator("#viewer .viewport-pane").nth(1)).toHaveAttribute("data-picture", /^(full|reduced)$/);
  // The sidebar is at the first series again, below the list of findings and documents, and still.
  await expect.poll(() => sidebar(page)).toBeLessThan(140);
  let last = -1;
  await expect
    .poll(async () => {
      const was = last;
      last = await sidebar(page);
      return last === was;
    }, { intervals: [300] })
    .toBe(true);
  await page.evaluate(() => {
    window.__scrolled = [];
    document.addEventListener("scroll", (event) => window.__scrolled.push(event.target), true);
  });
}
const sidebar = (page) =>
  page.evaluate(() => {
    const lists = [...document.querySelectorAll("#viewer #sidebar-pane-series, #viewer #sidebar-pane-series *")];
    return Math.max(...lists.map((el) => el.scrollTop));
  });
const rightClick = (page, pane) =>
  page.locator("#viewer .viewport-pane").nth(pane).locator(".viewport-area").click({ button: "right" });

test("a right click on another pane: its menu stays open while the sidebar goes to its series", async ({ page }) => {
  await open(page);
  const before = await sidebar(page);
  await rightClick(page, 1);
  await expect.poll(() => sidebar(page)).toBeGreaterThan(before + 100);
  await page.waitForTimeout(600); // the glide is over
  expect(await page.evaluate(() => window.__scrolled.length)).toBeGreaterThan(0);
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toBeHidden();
});

test("a scroll of the page, or of an element around the viewer, closes the menu; of a list beside it doesn't", async ({
  page,
}) => {
  await open(page, {
    head: '<link rel="stylesheet" href="box.css">',
    body:
      '<div id="own"><div class="long"></div></div>' +
      '<div id="around"><div id="viewer"></div><div class="long"></div></div><div class="long"></div>',
    assets: {
      "box.css":
        "html, body { height: auto; } .long { height: 2000px; } #own { height: 40px; overflow: auto; } " +
        "#around { height: 370px; overflow: auto; } #viewer { height: 360px; }",
    },
  });
  // What was scrolled just before the click, whose event comes a frame after it, has moved nothing since.
  await page.evaluate(() => {
    document.querySelector("#around").scrollTop = 30;
    const area = document.querySelector("#viewer .viewport-pane .viewport-area");
    const { left, top } = area.getBoundingClientRect();
    const at = { clientX: left + 60, clientY: top + 60, button: 2, bubbles: true, cancelable: true };
    area.dispatchEvent(new MouseEvent("contextmenu", at));
  });
  await expect.poll(() => page.evaluate(() => window.__scrolled.length)).toBeGreaterThan(0);
  await expect(menu(page)).toBeVisible();
  // Nor does the menu scroll the page to show the entry that has the focus.
  for (const key of ["End", "Home"]) await page.keyboard.press(key);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => document.querySelector("#around").scrollTop)).toBe(30);
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  const scroll = (selector) =>
    page.evaluate((s) => {
      const el = s ? document.querySelector(s) : document.scrollingElement;
      el.scrollTop += 5;
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, selector);
  for (const [selector, stays] of [["#own", true], ["#around", false], ["", false]]) {
    await rightClick(page, 0); // scrolls the pane into view first, where it isn't
    await expect(menu(page)).toBeVisible();
    await page.evaluate(() => window.__scrolled.splice(0));
    await scroll(selector);
    expect(await page.evaluate(() => window.__scrolled.length)).toBeGreaterThan(0);
    expect({ selector, open: await menu(page).isVisible() }).toEqual({ selector, open: stays });
  }
});

test("a viewer in a web component: a scroll of what that is in closes the menu", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/dcmnorm-icon/); // the start screen's picture, which a web component does not get
  await hostPage(page, {
    head: '<link rel="stylesheet" href="box.css">',
    body: '<div id="around"><div id="component"></div><div class="long"></div></div>',
    assets: {
      "box.css": ".long { height: 2000px; } #around { height: 700px; overflow: auto; } #component { height: 600px; }",
    },
  });
  await page.evaluate(async (studyUid) => {
    const { mount } = await import(window.__host.module);
    const inside = document.createElement("div");
    inside.style.height = "600px";
    document.getElementById("component").attachShadow({ mode: "open" }).append(inside);
    await mount(inside, { provider: await window.__host.provider(), studyUid });
  }, FIRST);
  await expect(page.locator("#component .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, {
    timeout: 30000,
  });
  await page.locator("#component .viewport-pane").first().locator(".viewport-area").click({ button: "right" });
  const open = page.locator("#component .vp-ctx-menu").first();
  await expect(open).toBeVisible();
  await page.evaluate(() => {
    document.querySelector("#around").scrollTop = 20;
  });
  await expect(open).toBeHidden();
});
