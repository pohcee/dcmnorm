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
  await expect(page.locator("#viewer .viewport-pane").nth(1).locator(".hud-quality")).toHaveText(/lossless/i);
  // The sidebar is at the first series again, and still.
  await expect.poll(() => sidebar(page)).toBeLessThan(100);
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
  const scroll = (selector, by = 5) =>
    page.evaluate(([s, px]) => {
      const el = s ? document.querySelector(s) : document.scrollingElement;
      el.scrollTop += px;
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, [selector, by]);
  for (const [selector, stays] of [["#own", true], ["#around", false], ["", false]]) {
    // click() scrolls the pane to where it presses, and that scroll's event can come after the menu is open.
    await page.evaluate(() => document.getElementById("viewer").scrollIntoView({ block: "nearest" }));
    await scroll(selector, 0);
    const box = await page.locator("#viewer .viewport-pane").first().boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + 100, { button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.evaluate(() => window.__scrolled.splice(0));
    await scroll(selector);
    expect(await page.evaluate(() => window.__scrolled.length)).toBeGreaterThan(0);
    expect({ selector, open: await menu(page).isVisible() }).toEqual({ selector, open: stays });
  }
});
