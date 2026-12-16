const { test, expect } = require("./fixtures");
const { stationPage, openOn, surfacePage, shownIn, showsImage, showsPatient, blank, SURFACE } = require("./station");

// A window on another screen whose own files, its script or its stylesheet, are refused or never come: one refusal is
// tried again by itself, and "Open screen" brings the window back when the files come again. The host opens by name, so
// it gives the same window every time.

const SCRIPT = "**/src/surface/index.js";
const STYLES = "**/src/shell/viewer.css";

test.beforeEach(({ consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
});

const bar = (page) => page.locator("#viewer .surface-bar");
const list = (page) => page.evaluate(() => window.__host.session.windows.list());
const openScreen = (page) => bar(page).getByRole("button", { name: "Open screen" }).click();
// A mark on the document in the window, which a reload takes away.
const mark = (surface) => surface.evaluate(() => (window.__mark = true) && 0);
const isMarked = (surface) => surface.evaluate(() => window.__mark === true);

// The window's page may be loaded again meanwhile, which only a locator can wait through.
async function comesBack(surface) {
  await expect(surface.locator(".viewport-pane").first()).toBeVisible({ timeout: 30000 });
  await showsImage(surface);
}

// The windows' requests of `pattern`: the first `count` end with `how`, "refuse" or "hang". The viewer's page has its own.
async function fault(page, pattern, how, count = Infinity) {
  const state = { asked: 0, isOver: false };
  await page.context().route(pattern, (route) => {
    const from = route.request().frame().page();
    if (from === page) return route.fallback();
    state.asked += 1;
    if (state.isOver || state.asked > count) return route.fallback();
    return how === "refuse" ? route.abort("connectionreset") : undefined;
  });
  return state;
}

for (const [what, pattern] of [["script", SCRIPT], ["stylesheet", STYLES]]) {
  test(`the window's ${what} refused once: it comes by itself`, async ({ page, context }) => {
    await stationPage(page, { screens: ["2"] });
    const refused = await fault(page, pattern, "refuse", 1);
    await openOn(page, "A");
    await comesBack(await surfacePage(context, "2"));
    expect(refused.asked).toBe(2);
    await expect(bar(page)).toHaveCount(0);
  });

  for (const how of ["refuse", "hang"]) {
    const name = { refuse: "refused", hang: "held" }[how];
    test(`the window's ${what} ${name}: "Open screen" brings it back`, async ({ page, context }) => {
      await stationPage(page, { screens: ["2"] });
      const broken = await fault(page, pattern, how);
      await openOn(page, "A");
      const two = await surfacePage(context, "2");
      await expect(bar(page)).toContainText("Screen 2 did not load.", { timeout: 15000 });
      expect(await list(page)).toEqual([{ screenId: "2", state: "closed" }]);
      // The window says what it is and what to do, and nothing of the patient.
      await expect(two.locator("body")).toContainText('"Open screen"');
      const said = await shownIn(two);
      expect(said).toMatchObject({ patient: "", image: false });
      // Nothing goes on asking by itself.
      expect(broken.asked).toBe(how === "refuse" ? 2 : 1);

      // Still broken: the viewer says so again.
      await openScreen(page);
      await expect(bar(page)).toHaveCount(0);
      await expect(bar(page)).toContainText("Screen 2 did not load.", { timeout: 15000 });

      broken.isOver = true;
      const pages = context.pages().length;
      await openScreen(page);
      await comesBack(two);
      await expect(bar(page)).toHaveCount(0);
      expect(await list(page)).toEqual([{ screenId: "2", state: "open" }]);
      expect(context.pages().length).toBe(pages);
      expect((await shownIn(two)).text).not.toContain('"Open screen"');
    });
  }
}

test("the page of a host's own that only loads the module: the same", async ({ page, context }) => {
  const own = `${process.env.DV_UITEST_WEB}/host/second.html`;
  await stationPage(page, { screens: ["2"], url: own });
  const script = SURFACE().replace("index.html", "index.js");
  await context.route(own, (route) =>
    route.fulfill({ contentType: "text/html", body: `<!DOCTYPE html><body><script type="module" src="${script}"></script>` }));
  await page.unroute(`${process.env.DV_UITEST_WEB}/host/**`); // of hostPage, which has no such page
  const refused = await fault(page, SCRIPT, "refuse");
  await page.evaluate(() => window.__host.mount({ station: window.__station.host }) && 0);
  const named = () => context.pages().find((p) => p.url() === own);
  await expect.poll(() => !!named()).toBe(true);
  await expect(bar(page)).toContainText("Screen 2 did not load.", { timeout: 20000 });
  refused.isOver = true;
  await openScreen(page);
  await comesBack(named());
});

test("a window with another page in it is neither loaded again nor closed", async ({ page, context }) => {
  const other = `${process.env.DV_UITEST_WEB}/other.html`;
  await context.route(other, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!DOCTYPE html><title>Other</title><p>Somebody's work</p>" }));
  await stationPage(page, { screens: ["2"], url: other });
  await openOn(page, "A");
  const two = context.pages().find((p) => p.url() === other);
  await mark(two);
  await expect(bar(page)).toContainText("Screen 2 did not load.", { timeout: 15000 });
  await openScreen(page);
  await expect(bar(page)).toContainText("Screen 2 did not load.", { timeout: 15000 });
  expect(two.isClosed()).toBe(false);
  expect(await isMarked(two)).toBe(true);
});

test("a window that failed and is another viewer's by now is taken over, not loaded again", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  const broken = await fault(page, SCRIPT, "refuse");
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await expect(bar(page)).toContainText("Screen 2 did not load.", { timeout: 15000 });
  broken.isOver = true;
  await two.reload();
  const [tab] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => window.open("", "tab-b") && 0)]);
  await stationPage(tab, { screens: ["2"] });
  await openOn(tab, "B");
  await showsPatient(two, "B");
  await mark(two);
  // Nobody asked for it: it stays the other one's.
  await page.waitForTimeout(1000);
  await showsPatient(two, "B");
  await openScreen(page);
  await showsImage(two);
  expect(await isMarked(two)).toBe(true);
  await expect(bar(tab)).toContainText("used by another viewer");
});

test("the page alone, without its script, says what it is", async ({ page }) => {
  await page.context().route(SCRIPT, (route) => route.abort("connectionreset"));
  await page.goto(`${process.env.DV_UITEST_WEB}${SURFACE()}`);
  await expect(page.locator("body")).toContainText("second screen of the viewer");
  await page.context().unroute(SCRIPT);
  await page.reload();
  await blank(page);
  await expect(page.locator("body")).not.toContainText("second screen of the viewer");
});
