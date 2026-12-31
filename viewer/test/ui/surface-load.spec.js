const { test, expect } = require("./fixtures");
const station = require("./station");
const { openOn, mountOn, surfacePage, record, shownIn, showsImage, showsPatient, blank, SURFACE } = station;

// A window on another screen whose own files, its script or its stylesheet, are refused or never come: one refusal is
// tried again by itself, and "Open screen" or a reload of the window brings it back when the files come again. The host
// opens by name, so it gives the same window every time.

const SCRIPT = "**/src/surface/index.js";
const STYLES = "**/src/shell/viewer.css";

const ADVICE = "Reload this window, or open the screen again from the bar at the top of the viewer, if there is one.";
const PAGE_MS = 4000; // in place of the viewer's 10 s
const OLD_MS = 2500; // and of its 5 s

// Some wait for that limit more than once, on a machine that may be busy.
test.setTimeout(90000);
test.beforeEach(({ consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
});

async function stationPage(page, options) {
  await station.stationPage(page, options);
  await page.evaluate(async (limits) => {
    const { load } = await import(window.__host.module);
    await load(document.body);
    Object.assign(globalThis.DV.SurfaceManager, limits);
  }, { PAGE_MS, OLD_MS });
}

// A second page of the host, which `page` opened: both find the same windows by their names.
async function secondTab(page) {
  const [tab] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => window.open("", "tab-b") && 0)]);
  await stationPage(tab, { screens: ["2"] });
  return tab;
}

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
  const held = [];
  const state = { asked: 0, isOver: false, letThrough: () => Promise.all(held.map((route) => route.fallback())) };
  await page.context().route(pattern, (route) => {
    const from = route.request().frame().page();
    if (from === page) return route.fallback();
    state.asked += 1;
    if (state.isOver || state.asked > count) return route.fallback();
    return how === "refuse" ? route.abort("connectionreset") : void held.push(route);
  });
  return state;
}

const failed = (page) => expect(bar(page)).toContainText("Screen 2 did not load.", { timeout: 20000 });
const words = async (surface) => (await surface.locator("body").innerText()).replace(/\s+/g, " ");
const says = (surface, text) => expect.poll(() => words(surface), { timeout: 20000 }).toContain(text);

// The pages that this window goes to from now on.
function navigations(surface) {
  const urls = [];
  surface.on("request", (request) => {
    const isOwn = request.isNavigationRequest() && request.frame() === surface.mainFrame();
    if (isOwn) urls.push(new URL(request.url()).search);
  });
  return urls;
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
      await failed(page);
      expect(await list(page)).toEqual([{ screenId: "2", state: "closed" }]);
      // The window says what it is and what to do, and nothing of the patient.
      await says(two, ADVICE);
      const said = await shownIn(two);
      expect(said).toMatchObject({ patient: "", image: false });
      // Nothing goes on asking by itself.
      expect(broken.asked).toBe(how === "refuse" ? 2 : 1);

      // Still broken: the viewer says so again.
      await openScreen(page);
      await expect(bar(page)).toHaveCount(0);
      await failed(page);

      broken.isOver = true;
      const pages = context.pages().length;
      await openScreen(page);
      await comesBack(two);
      await expect(bar(page)).toHaveCount(0);
      expect(await list(page)).toEqual([{ screenId: "2", state: "open" }]);
      expect(context.pages().length).toBe(pages);
      expect((await shownIn(two)).text).not.toContain("Reload this window");
    });
  }
}

// The package has an entry point for the module, at its root.
for (const entry of ["/src/surface/index.js", "/surface.js"]) {
  test(`the page of a host's own that only loads ${entry}: the same`, async ({ page, context }) => {
    const own = `${process.env.DV_UITEST_WEB}/host/second.html`;
    await stationPage(page, { screens: ["2"], url: own });
    const script = `${process.env.DV_UITEST_BASE}${entry}`;
    const body = `<!DOCTYPE html><body><script type="module" src="${script}"></script>`;
    await context.route(own, (route) => route.fulfill({ contentType: "text/html", body }));
    await context.route("**/surface.js", (route) =>
      route.fulfill({ contentType: "text/javascript", body: 'import "./src/surface/index.js";' }));
    await page.unroute(`${process.env.DV_UITEST_WEB}/host/**`); // of hostPage, which has no such page
    const refused = await fault(page, SCRIPT, "refuse");
    await mountOn(page);
    const named = () => context.pages().find((p) => p.url() === own);
    await expect.poll(() => !!named()).toBe(true);
    const gone = navigations(named());
    await failed(page);
    refused.isOver = true;
    await openScreen(page);
    await comesBack(named());
    expect(gone.length).toBeGreaterThan(0);
  });
}

test("a window with another page in it is neither loaded again nor closed", async ({ page, context }) => {
  const other = `${process.env.DV_UITEST_WEB}/other.html`;
  await context.route(other, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!DOCTYPE html><title>Other</title><p>Somebody's work</p>" }));
  await stationPage(page, { screens: ["2"], url: other });
  await openOn(page, "A");
  const two = context.pages().find((p) => p.url() === other);
  await mark(two);
  await failed(page);
  await openScreen(page);
  await failed(page);
  expect(two.isClosed()).toBe(false);
  expect(await isMarked(two)).toBe(true);
});

for (const [clock, isStopped] of [["", false], [", and the first one's clock is stopped", true]]) {
  test(`a window that failed and is another viewer's by now is left to it${clock}`, async ({ page, context }) => {
    await stationPage(page, { screens: ["2"] });
    const broken = await fault(page, SCRIPT, "refuse");
    await openOn(page, "A");
    const two = await surfacePage(context, "2");
    await failed(page);
    broken.isOver = true;
    if (isStopped) await page.evaluate(() => Array.from({ length: 5000 }, (_, i) => clearInterval(i)) && 0);
    await two.reload();
    const tab = await secondTab(page);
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
}

// The patients that the window of screen 2 has shown.
const patientsOf = (seen) =>
  [...new Set(seen().filter((e) => e.window === "2" && e.patient).map((e) => e.patient))];

test("a viewer that gave a window up doesn't take it when another one lets it go", async ({ page, context }) => {
  const seen = await record(context);
  await stationPage(page, { screens: ["2"] });
  const broken = await fault(page, SCRIPT, "refuse");
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await failed(page);
  const tab = await secondTab(page);
  broken.isOver = true;
  await openOn(tab, "B");
  await showsPatient(two, "B");
  await expect(bar(page)).toContainText("Screen 2 is used by another viewer.");
  await tab.evaluate(() => window.__host.session.close());
  await blank(two);
  await page.waitForTimeout(1500);
  await blank(two);
  expect(patientsOf(seen)).toEqual(["B"]);
  // It is there for the one who asks.
  await openScreen(page);
  await showsImage(two);
});

test("two viewers gave a window up and it is reloaded: the last to open it has it", async ({ page, context }) => {
  const seen = await record(context);
  await stationPage(page, { screens: ["2"] });
  const broken = await fault(page, SCRIPT, "refuse");
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await failed(page);
  const tab = await secondTab(page);
  await openOn(tab, "B");
  await failed(tab);
  broken.isOver = true;
  await two.reload();
  await showsPatient(two, "B");
  await expect(bar(tab)).toHaveCount(0);
  await expect(bar(page)).toContainText("Screen 2 is used by another viewer.");
  expect(patientsOf(seen)).toEqual(["B"]);
});

test("two viewers wait for a window's page: the last to open it keeps it", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  const broken = await fault(page, SCRIPT, "hang");
  const patiently = (viewer) => viewer.evaluate(() => (globalThis.DV.SurfaceManager.PAGE_MS = 60000) && 0);
  await patiently(page);
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  const tab = await secondTab(page);
  await patiently(tab);
  await openOn(tab, "B");
  await broken.letThrough();
  await expect(bar(page)).toContainText("Screen 2 is used by another viewer.");
  await showsPatient(two, "B");
  await page.waitForTimeout(500);
  await showsPatient(two, "B");
  await expect(bar(tab)).toHaveCount(0);
});

test("a window that another page of the host's opened comes back with \"Open screen\" only", async ({
  page,
  context,
}) => {
  await stationPage(page, { screens: ["2"] });
  const [other] = await Promise.all([
    page.waitForEvent("popup"),
    page.evaluate(() => (window.__opener = window.open("", "opener")) && 0),
  ]);
  await station.stationPage(other, { screens: [] });
  await other.evaluate(() => {
    window.openFor = (url, name) => {
      const w = window.open("", name);
      if (w.location.href === "about:blank") w.location.replace(url);
      return w;
    };
  });
  await page.evaluate((url) => {
    window.__station.host.openSurface = async (id) => window.__opener.openFor(url, `screen-${id}`);
  }, SURFACE());
  const broken = await fault(page, SCRIPT, "refuse");
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await failed(page);
  broken.isOver = true;
  await two.reload();
  await page.waitForTimeout(1500);
  await blank(two);
  await failed(page);
  await openScreen(page);
  await comesBack(two);
});

test("a window that was there before the viewer asked: a refused script comes by itself", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  const refused = await fault(page, SCRIPT, "refuse", 1);
  await page.evaluate((url) => window.open(url, "screen-2") && 0, SURFACE());
  const two = await surfacePage(context, "2");
  await two.waitForLoadState("load");
  await page.waitForTimeout(500);
  await openOn(page, "A");
  await comesBack(two);
  expect(refused.asked).toBe(2);
  await expect(bar(page)).toHaveCount(0);
});

// What a page of another version, or one that fails, may be.
for (const [what, api, tries] of [
  ["of another version", "{ version: 2, owned: false, adopt() {} }", 1],
  ["that can't be taken", '{ version: 1, owned: false, adopt() { throw new Error("no"); } }', 2],
]) {
  test(`a page ${what} is not tried for ever`, async ({ page }) => {
    await stationPage(page, { screens: ["2"] });
    await page.evaluate(() => {
      globalThis.DV.SurfaceManager.PAGE_MS = 1000;
    });
    await page.context().route(SCRIPT, (route) =>
      route.fulfill({ contentType: "text/javascript", body: `window.DVSurface = ${api};` }));
    const given = [];
    page.on("console", (message) => {
      if (message.text().includes("has not loaded the surface page")) given.push(message.text());
    });
    await openOn(page, "A");
    await failed(page);
    await page.waitForTimeout(5000);
    expect(given).toHaveLength(tries);
    await failed(page);
  });
}

test("the page alone, without its script, says what it is", async ({ page }) => {
  test.skip(!!process.env.DV_UITEST_SITE, "the page of other screens (src/surface/index.html) isn't in a built site");
  await page.context().route(SCRIPT, (route) => route.abort("connectionreset"));
  await page.goto(`${process.env.DV_UITEST_WEB}${SURFACE()}`);
  await expect(page.locator("body")).toContainText("a screen of the viewer");
  await page.context().unroute(SCRIPT);
  await page.reload();
  await blank(page);
  await expect(page.locator("body")).not.toContainText("a screen of the viewer");
});

test("the reader reloads a window that failed: the viewer takes it", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  const broken = await fault(page, SCRIPT, "refuse");
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await failed(page);
  // In vain: it says the same as before.
  await two.reload();
  await says(two, ADVICE);
  await failed(page);
  broken.isOver = true;
  await two.reload();
  await comesBack(two);
  await expect(bar(page)).toHaveCount(0);
  expect(await list(page)).toEqual([{ screenId: "2", state: "open" }]);
});

test("a script that comes after the limit: the viewer takes the window", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  const broken = await fault(page, SCRIPT, "hang");
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await failed(page);
  await mark(two);
  await broken.letThrough();
  await comesBack(two);
  expect(await isMarked(two)).toBe(true);
  await expect(bar(page)).toHaveCount(0);
});

test("two windows failed and the bar dismissed: each comes back when it is reloaded", async ({ page, context }) => {
  await stationPage(page, { screens: ["2", "3"] });
  const broken = await fault(page, SCRIPT, "refuse");
  await openOn(page, "A");
  const windows = [await surfacePage(context, "2"), await surfacePage(context, "3")];
  await expect(bar(page).getByRole("button", { name: "Open screens" })).toBeVisible({ timeout: 20000 });
  await bar(page).getByRole("button", { name: "Dismiss" }).click();
  await expect(bar(page)).toHaveCount(0);
  broken.isOver = true;
  for (const surface of windows) {
    await says(surface, ADVICE);
    await surface.reload();
    await comesBack(surface);
  }
  expect((await list(page)).map((w) => w.state)).toEqual(["open", "open"]);
  await expect(bar(page)).toHaveCount(0);
});

test("a window that nobody takes says what to do", async ({ page }) => {
  test.skip(!!process.env.DV_UITEST_SITE, "the page of other screens (src/surface/index.html) isn't in a built site");
  await page.clock.install();
  await page.goto(`${process.env.DV_UITEST_WEB}${SURFACE()}`);
  await expect.poll(() => page.evaluate(() => !!window.DVSurface)).toBe(true);
  await page.clock.runFor(1000);
  await expect(page.locator(".surface-cover")).toHaveText("Waiting for the viewer...");
  await page.clock.runFor(11000);
  await says(page, ADVICE);
});

// The host sends the window that failed to another address as it gives it.
for (const [when, isNextMount] of [["opened again", false], ["opened by the next viewer of the page", true]]) {
  for (const answer of ["at once", "late"]) {
    test(`the host navigates a window that is ${when}, and it answers ${answer}`, async ({ page, context }) => {
      await stationPage(page, { screens: ["2"] });
      const broken = await fault(page, SCRIPT, "refuse");
      await openOn(page, "A");
      const two = await surfacePage(context, "2");
      await failed(page);
      const second = `${SURFACE()}?second`;
      await context.route(`**${SURFACE()}?second`, async (route) => {
        if (answer === "late") await new Promise((resolve) => setTimeout(resolve, 1500));
        await route.fallback();
      });
      await page.evaluate((url) => {
        window.__station.host.openSurface = async (id) => window.open(url, `screen-${id}`);
      }, second);
      broken.isOver = true;
      const gone = navigations(two);
      if (isNextMount) {
        await page.evaluate(() => window.__host.session.close());
        await openOn(page, "A");
      } else await openScreen(page);
      await comesBack(two);
      await page.waitForTimeout(1000);
      expect(gone).toEqual(["?second"]);
      expect(two.url()).toContain(second);
      await showsImage(two);
    });
  }
}

test("a host's page with a surface.js of its own is never loaded again", async ({ page, context }) => {
  const own = `${process.env.DV_UITEST_WEB}/own.html`;
  await context.route(own, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!DOCTYPE html><textarea></textarea><script type="module" src="/js/surface.js"></script>',
    }));
  await context.route("**/js/surface.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: "document.title = 'Own';" }));
  await stationPage(page, { screens: ["2"], url: own });
  await openOn(page, "A");
  const two = context.pages().find((p) => p.url() === own);
  const gone = navigations(two);
  await failed(page);
  await openScreen(page);
  await expect(bar(page)).toHaveCount(0);
  await failed(page);
  expect(gone).toEqual([]);
});

test("a window that failed with one patient shows only the next one", async ({ page, context }) => {
  const seen = await record(context);
  await stationPage(page, { screens: ["2"] });
  const broken = await fault(page, SCRIPT, "refuse");
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await failed(page);
  await page.evaluate(() => window.__host.session.close());
  broken.isOver = true;
  await mountOn(page, "B");
  await showsPatient(two, "B");
  await page.waitForTimeout(1000);
  await showsPatient(two, "B");
  const patients = seen().filter((entry) => entry.window === "2").map((entry) => entry.patient);
  expect(new Set(patients.filter(Boolean))).toEqual(new Set(["B"]));
});

// After a reload for a newer version of the viewer the windows are still there, with the page of the older one.
for (const [name, count] of [["the new page comes", 1], ["it stays the old one, which is used", Infinity]]) {
  test(`a window with the page of another version is loaded again, once: ${name}`, async ({ page, context }) => {
    let asked = 0;
    await context.route("**/src/version.js", (route) => {
      if (route.request().frame().page() === page) return route.fallback();
      asked += 1;
      return asked > count ? route.fallback() : route.fulfill({ contentType: "text/javascript", body: 'export const VERSION = "0.0.1";' });
    });
    await stationPage(page, { screens: ["2"] });
    await openOn(page, "A");
    const two = await surfacePage(context, "2");
    await comesBack(two);
    const current = await page.evaluate(() => globalThis.DV.viewerVersion);
    expect(await two.evaluate(() => window.DVSurface.viewer)).toBe(count === 1 ? current : "0.0.1");
    await two.waitForTimeout(1500);
    expect(asked).toBe(2);
    await showsPatient(two, "A");
  });
}
