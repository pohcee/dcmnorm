const { test, expect } = require("./fixtures");

// window.DcmnormViewer on the viewer's own page (app/page.js): whole from the moment page.js has run, also while the
// viewer's scripts are still on their way, or don't come.

const read = (page) =>
  page.evaluate(() => {
    const api = window.DcmnormViewer;
    return {
      plugins: api.PLUGINS,
      missing: api.missingFeatures(window),
      none: api.missingFeatures({}).length,
      can: api.can("identity"),
      sink: api.sink(),
      given: api.plugins(),
      identity: api.identity(),
      session: api.session,
    };
  });
const IDLE = {
  plugins: ["protocolStore", "stateStore", "registrationStore", "reporting", "identity"],
  missing: [],
  none: 3,
  can: false,
  sink: null,
  given: {},
  identity: null,
  session: null,
};

test("DcmnormViewer answers before the viewer's scripts are loaded, and after", async ({ page }) => {
  await page.addInitScript(() => {
    window.DV_AUTOSTART = false;
  });
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/src/viewer/lib/page.js", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`, { waitUntil: "commit" });
  await page.waitForFunction(() => window.DcmnormViewer);
  expect(await page.evaluate(() => typeof globalThis.DV.byId)).toBe("undefined");
  expect(await read(page)).toEqual(IDLE);
  // It waits for the scripts, which know where the indexes are.
  await page.evaluate(() => {
    window.__cleared = window.DcmnormViewer.clearFrameIndexCache().then((v) => `cleared ${v}`);
  });
  release();
  expect(await page.evaluate(() => window.__cleared)).toBe("cleared true");
  expect(await page.evaluate(() => typeof globalThis.DV.byId)).toBe("function");
  expect(await read(page)).toEqual(IDLE);
});

test("clearFrameIndexCache says that nothing was cleared when the browser's storage never answers", async ({ page }) => {
  await page.addInitScript(() => {
    window.DV_AUTOSTART = false;
    IDBFactory.prototype.open = () => ({});
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await page.waitForFunction(() => window.DcmnormViewer);
  expect(await page.evaluate(() => window.DcmnormViewer.clearFrameIndexCache())).toBe(false);
});
