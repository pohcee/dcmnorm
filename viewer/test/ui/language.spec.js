// The language of the viewer's words (docs/viewer.md "Languages"): config.language and config.messages as a host gives
// them to mount(), what is loaded for them, the windows on other screens, and the build for a page opened from disk.
// The Spanish expected is read from the catalog itself, so that a better word there changes no test.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test, expect } = require("./fixtures");
// The page opened from disk asks for file: addresses, which the fixtures refuse (as package.spec.js does).
const { test: plainTest } = require("@playwright/test");
const { hostPage, expectImage, studyFiles } = require("./host-page");
const { stationPage, openOn, surfacePage, showsImage } = require("./station");
const { catalogs } = require("../i18n-texts");

const ES = catalogs()["es-419"];
const es = (english) => {
  if (typeof ES[english] !== "string") throw new Error(`es-419 has no "${english}"`);
  return ES[english];
};
const $ = (page, selector) => page.locator(`#viewer ${selector}`);
const NOTICE = "#local-topbar-notice";
const SCROLL_TITLE = "Scroll (S; Page Up/Down or ↑/↓ always scroll) — mouse wheel scrolls through the series";

// The catalogs asked for, by file name.
function catalogsAsked(context) {
  const asked = [];
  context.on("request", (request) => {
    const match = /\/messages\/([^/?#]+\.js)/.exec(request.url());
    if (match) asked.push(match[1]);
  });
  return asked;
}

function warnings(page) {
  const lines = [];
  page.on("console", (message) => {
    if (message.type() === "warning" && message.text().includes("[viewer]")) lines.push(message.text());
  });
  return lines;
}

async function open(page, options) {
  await hostPage(page);
  await page.evaluate((given) => window.__host.open(given), options);
  await expectImage(page);
}

async function paneMenu(page) {
  await page.keyboard.press("Escape");
  await page.locator(".viewport-area").first().click({ button: "right", position: { x: 200, y: 200 } });
  const menu = page.locator(".vp-ctx-menu").first();
  await expect(menu).toBeVisible();
  return menu;
}

test("English: no catalog is loaded, and the words are the viewer's own", async ({ page, context }) => {
  const asked = catalogsAsked(context);
  await open(page, {});
  await expect($(page, NOTICE)).toHaveText("Not for diagnostic use");
  await expect($(page, "#btn-tool-scroll")).toHaveAttribute("title", SCROLL_TITLE);
  await expect(page.locator("#viewer > .dv-viewer, #viewer .dv-viewer").first()).not.toHaveAttribute("lang", /./);
  await expect(await paneMenu(page)).toContainText("Reset view");
  expect(asked).toEqual([]);
});

test("config.language es-MX: the Spanish catalog alone, in the markup, the panes' menus and the dates", async ({ page, context }) => {
  const asked = catalogsAsked(context);
  await open(page, { config: { language: "es-MX", dateFormat: "DD/MM/YYYY" } });
  await expect(page.locator("#viewer .dv-viewer")).toHaveAttribute("lang", "es-419");
  await expect($(page, NOTICE)).toHaveText(es("Not for diagnostic use"));
  await expect($(page, "#local-help-link")).toHaveAttribute("aria-label", es("Help"));
  await expect($(page, "#btn-tool-scroll")).toHaveAttribute("title", es(SCROLL_TITLE));
  await expect($(page, "#patient-info-meta")).toContainText("01/01/1970");
  const menu = await paneMenu(page);
  await expect(menu).toContainText(es("Reset view"));
  await expect(menu).not.toContainText("Reset view");
  expect(asked).toEqual(["es-419.js"]);
});

test("the host's messages come first; an unknown language is English; configure doesn't change it", async ({ page, context }) => {
  const asked = catalogsAsked(context);
  const lines = warnings(page);
  await open(page, { config: { language: "xx", messages: { "Not for diagnostic use": "Host words", Help: 42 } } });
  await expect($(page, NOTICE)).toHaveText("Host words");
  await expect($(page, "#local-help-link")).toHaveAttribute("aria-label", "Help");
  expect(lines.join("\n")).toContain('config.messages["Help"]');
  expect(asked).toEqual([]);

  await page.evaluate(() => window.__host.session.configure({ language: "es-419" }));
  await expect.poll(() => lines.join("\n")).toContain("config.language: is read when the viewer is mounted");
  await expect($(page, NOTICE)).toHaveText("Host words");
  expect(asked).toEqual([]);
});

test("mounted again in another language, and back in English", async ({ page }) => {
  await open(page, { config: { language: "es" } });
  await expect($(page, NOTICE)).toHaveText(es("Not for diagnostic use"));
  await page.evaluate(() => window.__host.session.close({ ask: false }));
  await page.evaluate(() => window.__host.open({}));
  await expectImage(page);
  await expect($(page, NOTICE)).toHaveText("Not for diagnostic use");
  await expect(await paneMenu(page)).toContainText("Reset view");
});

test("a window on another screen speaks the language of the viewer that owns it", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  await openOn(page, "A", { config: { language: "es-419" } });
  const surface = await surfacePage(context, "2");
  await surface.setViewportSize({ width: 1900, height: 900 });
  await showsImage(surface);
  await expect(surface.locator("#btn-tool-scroll")).toHaveAttribute("title", es(SCROLL_TITLE));
  await surface.locator(".viewport-area").first().click({ button: "right", position: { x: 150, y: 200 } });
  await expect(surface.locator(".vp-ctx-menu").first()).toContainText(es("Reset view"));
});

test("the viewer's files don't load: it says so in the language, the error is English", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/Failed to load resource/);
  await hostPage(page);
  const catalog = page.waitForEvent("requestfinished", (request) => request.url().includes("/messages/es-419.js"));
  await page.route("**/src/shell/viewer.css*", async (route) => {
    await catalog;
    await new Promise((done) => setTimeout(done, 300)); // it has run
    await route.abort();
  });
  const message = await page.evaluate(() => window.__host.open({ config: { language: "es" } }).then(() => "", (error) => error.message));
  expect(message).toContain("the viewer's styles could not be loaded");
  const said = es("The viewer could not be loaded: {reason}. Check the connection and open the study again.");
  await expect(page.locator("#viewer [role=alert]")).toContainText(said.split("{reason}")[0]);
});

test("a study that can't be opened: the page says it in the language, the host's error is English", async ({ page }) => {
  await hostPage(page);
  const got = await page.evaluate(async () => {
    const { constructor: FileListProvider } = await window.__host.provider();
    const provider = new FileListProvider([new File(["no DICOM"], "a.txt")]);
    const session = await window.__host.mount({ config: { language: "es" }, provider });
    return session.opened.then(() => null, (error) => [error.code, error.message]);
  });
  expect(got).toEqual(["DV_NO_STUDIES", "No DICOM studies were found there."]);
  await expect($(page, "#local-start-message")).toContainText(es("No DICOM studies were found there."));
});

plainTest("the build without ES modules: a page opened from disk loads the catalog beside its script", async ({ page, context }) => {
  plainTest.skip(!!process.env.DV_UITEST_SITE, "the package is built here");
  plainTest.setTimeout(150000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-language-ui-"));
  try {
    const built = path.join(tmp, "built");
    const { buildPackage } = await import("../../scripts/build-package.mjs");
    await buildPackage({ out: built });
    const disc = path.join(tmp, "disc #1");
    fs.cpSync(path.join(built, "classic"), path.join(disc, "viewer"), { recursive: true });
    fs.renameSync(path.join(disc, "viewer", "messages"), path.join(disc, "viewer", "LANG"));
    fs.writeFileSync(
      path.join(disc, "index.html"),
      '<!DOCTYPE html><html><head><meta charset="utf-8"><style>html, body { height: 100%; margin: 0; } #viewer { height: 100%; }</style>' +
        '<script src="viewer/dcmnorm-viewer.js" data-messages="LANG"></script></head><body><div id="viewer"></div></body></html>',
    );
    const asked = [];
    context.on("request", (request) => asked.push(request.url()));
    await page.goto(`${pathToFileURL(disc).href}/index.html`);
    const files = (await studyFiles()).A;
    await page.evaluate(async (given) => {
      const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const element = document.getElementById("viewer");
      await window.DcmnormViewer.load(element);
      const provider = new window.DVProviders.FileListProvider(
        given.map((f) => new File([bytes(f.base64)], f.path.split("/").pop())),
        { paths: given.map((f) => f.path) },
      );
      window.session = await window.DcmnormViewer.mount(element, { provider, config: { language: "es-419" } });
      await window.session.opened;
    }, files);
    await expect(page.locator(NOTICE)).toHaveText(es("Not for diagnostic use"));
    await expect(page.locator("#btn-tool-scroll")).toHaveAttribute("title", es(SCROLL_TITLE));
    expect(asked.filter((url) => url.endsWith("es-419.js")).map((url) => url.split("/viewer/")[1])).toEqual(["LANG/es-419.js"]);
    await page.evaluate(() => window.session.close({ ask: false }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
