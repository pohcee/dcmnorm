// Test fixtures shared by every spec. `consoleErrors` (automatic) fails a test on any console error or uncaught page
// error that the test did not allow with consoleErrors.allow(/regex/), and on any request (page, worker, iframe) whose
// origin is not the static server's (DV_UITEST_WEB): the viewer makes no network request of its own. A test that answers the
// requests to another origin itself (page.route) says so with consoleErrors.allowOrigin(origin).
// `page` gets window.__dvTest before any page script runs: slideTileColour(level, column, row, path, plane), the
// synthetic slide's tile colour rule (test/fixtures.mjs slideTileColour, the same function).
// page.goto() and reload() of the viewer's own page wait until its start screen is there, or what it says instead: the
// browser's load event doesn't wait for the viewer's scripts, which are loaded before their elements are on the page.
// With a waitUntil of the test's own they don't wait.
// A dialog is where it stays from its first frame on (dialogsStandStill).
// DV_UITEST_CPU_THROTTLE (below) slows the pages' CPU down.
// WebKit (DV_UITEST_WEBKIT) says two things of its own that are allowed there (WEBKIT_SAYS): a refused inline style
// for every <select> a script makes under a policy without 'unsafe-inline' (its own inner style: nothing of the
// viewer's sets one; jQuery's and Sizzle's start-up checks make two), and a failed load of the module-worker check's
// blob, which src/start.js revokes at once. Chromium says neither, so a style attribute of the viewer's still fails there.
const path = require("node:path");
const { test: base, expect } = require("@playwright/test");

const WEBKIT_SAYS = [
  /^Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive/,
  /^Failed to load resource \(blob:/,
];

// In the page: whether the viewer's own page is there, for who may start it too (DV_AUTOSTART).
function ownPageIsThere() {
  if (document.querySelector("#viewer [role=alert]:not(.dv-viewer *)")) return true;
  if (!window.DV || !window.DV.DcmnormViewer) return false;
  const off = (el) => (el.getAttribute("data-dv-autostart") || "").toLowerCase() === "false";
  if (window.DV_AUTOSTART === false || off(document.documentElement) || off(document.body)) return true;
  const root = document.querySelector("#viewer > .dv-viewer");
  return !!root && !root.hasAttribute("data-dv-loading");
}

function waitForOwnPage(page) {
  const own = `${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`;
  for (const [name, optionsAt] of Object.entries({ goto: 1, reload: 0 })) {
    const go = page[name].bind(page);
    page[name] = async (...args) => {
      const response = await go(...args);
      const isOwn = page.url().split(/[?#]/)[0] === own;
      if (isOwn && !(args[optionsAt] && args[optionsAt].waitUntil)) await page.waitForFunction(ownPageIsThere);
      return response;
    };
  }
}

// DV_UITEST_CPU_THROTTLE=4: every page of the test runs with its CPU slowed down that many times (Chromium's CDP
// Emulation.setCPUThrottlingRate), to bring out what depends on timing.
async function throttle(page) {
  const rate = Number(process.env.DV_UITEST_CPU_THROTTLE);
  if (!(rate > 1)) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
}

// In the page: Bootstrap slides a dialog into its place. On a slow machine two frames can look alike before it has begun to, a click is taken for
// safe, and the button moves away between the mouse button's going down and up: then nothing is clicked.
function dialogsStandStill() {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(".modal.fade .modal-dialog { transition: none !important; transform: none !important; }");
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

const test = base.extend({
  page: async ({ page }, use) => {
    waitForOwnPage(page);
    await throttle(page);
    page.context().on("page", (other) => throttle(other).catch(() => {}));
    const F = await import(path.join(__dirname, "../fixtures.mjs"));
    await page.context().addInitScript(dialogsStandStill);
    await page.addInitScript(`window.__dvTest = Object.freeze({ slideTileColour: ${F.slideTileColour.toString()} });`);
    await use(page);
  },
  consoleErrors: [
    async ({ context, browserName }, use, testInfo) => {
      const origin = new URL(process.env.DV_UITEST_WEB).origin;
      const errors = [];
      const allowed = browserName === "webkit" ? WEBKIT_SAYS.slice() : [];
      const outside = [];
      const answered = new Set([origin]);
      const watch = (page) => {
        page.on("console", (msg) => {
          if (msg.type() !== "error") return;
          const loc = msg.location();
          errors.push(`${msg.text()}${loc && loc.url ? ` (${loc.url}:${loc.lineNumber})` : ""} [page ${page.url()}]`);
        });
        page.on("pageerror", (err) => errors.push(`uncaught: ${err.stack || err.message} [page ${page.url()}]`));
      };
      context.pages().forEach(watch);
      context.on("page", watch);
      context.on("request", (r) => {
        const url = r.url();
        if (/^(data|blob|about):/.test(url)) return;
        if (!answered.has(new URL(url).origin)) outside.push(url);
      });
      await use({
        allow: (re) => allowed.push(re),
        allowOrigin: (other) => answered.add(other),
        get all() {
          return errors.slice();
        },
      });
      const unexpected = errors.filter((e) => !allowed.some((re) => re.test(e)));
      if (errors.length) await testInfo.attach("console-errors.txt", { body: errors.join("\n"), contentType: "text/plain" });
      expect(outside, "requests outside the static origin").toEqual([]);
      expect(unexpected, "unexpected console errors").toEqual([]);
    },
    { auto: true },
  ],
});

module.exports = { test, expect };
