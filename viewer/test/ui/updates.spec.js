const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// The notice about a newer version, and the reload that gets it (src/updates.js, docs/viewer.md "Newer versions").

const VIEWER = path.resolve(__dirname, "../..");
const { version: RUNNING } = JSON.parse(fs.readFileSync(path.join(VIEWER, "package.json"), "utf8"));
const NEXT = "99.1.0";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".png": "image/png", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2" };

const menu = (page) => page.locator("#dv-update-menu");
const icon = (page) => page.locator("#dv-btn-update");

// A viewer folder of the version NEXT.
function nextViewer(to) {
  for (const name of ["app", "src", "types", "scripts", "licenses", "LICENSE", "NOTICE", "README.package.md", "package.json", "version.json"]) fs.cpSync(path.join(VIEWER, name), path.join(to, name), { recursive: true });
  for (const name of ["package.json", "version.json", "src/version.js"]) {
    const file = path.join(to, name);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(RUNNING, NEXT));
  }
  return to;
}

// Serves `site.dir`, and lets the browser keep everything for an hour without asking, but the page.
async function serve(site) {
  const asked = [];
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/\/$/, "/index.html");
    asked.push(name);
    const file = path.join(site.dir, name);
    if (!fs.existsSync(file)) return void res.writeHead(404).end();
    const type = TYPES[path.extname(file)] || "application/octet-stream";
    res.writeHead(200, { "content-type": type.startsWith("text/") ? `${type}; charset=utf-8` : type, "cache-control": type === "text/html" ? "no-cache" : "max-age=3600" }).end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { asked, origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve) && server.closeAllConnections()) };
}

test("an icon says that there is a newer version, and the reader can switch it off", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(async () => {
    window.latest = null;
    await window.__host.open({ updates: { latest: () => window.latest } });
    window.found = [];
    window.__host.session.on("update-available", (event) => window.found.push(event));
  });
  const check = (latest) => page.evaluate((v) => ((window.latest = v), window.__host.session.updates.check()), latest);
  expect(await check(RUNNING)).toEqual({ running: RUNNING, latest: RUNNING, isNewer: false });
  await expect(icon(page)).toBeHidden();
  expect(await check("0.0.1")).toMatchObject({ isNewer: false });
  await expect(icon(page)).toBeHidden();

  expect(await check(NEXT)).toEqual({ running: RUNNING, latest: NEXT, isNewer: true });
  await check(NEXT);
  expect(await page.evaluate(() => window.found)).toEqual([{ running: RUNNING, latest: NEXT }]);
  await icon(page).click();
  await expect(menu(page)).toContainText(`Version ${NEXT} of the viewer is available. This page runs ${RUNNING}.`);
  await page.keyboard.press("Escape");

  await page.evaluate(() => window.__host.session.configure({ updates: false }));
  await expect(icon(page)).toBeHidden();
  await page.evaluate(() => window.__host.session.configure({ updates: null }));
  await expect(icon(page)).toBeVisible();

  await page.locator("#btn-info-select > button").click();
  await expect(page.locator("#btn-updates")).toHaveAttribute("aria-checked", "true");
  await page.locator("#btn-updates").click();
  await expect(icon(page)).toBeHidden();
  const file = await page.evaluate(() => window.__host.session.settings.export());
  expect(file.settings.updates).toEqual({ shown: false });
  await page.evaluate((given) => window.__host.session.settings.import({ ...given, settings: { updates: { shown: true } } }), file);
  await expect(icon(page)).toBeVisible();
});

test("a host's own reload comes after the session is closed; one that can't reach the version leaves the study open", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(async (next) => {
    window.told = [];
    await window.__host.open({ updates: { latest: () => next, reload: (found) => void window.told.push(found) } });
    window.__host.session.on("closed", (event) => window.told.push(event));
    await window.__host.session.updates.check();
  }, NEXT);
  await icon(page).click();
  await page.locator("#dv-update-reload").click();
  await expect.poll(() => page.evaluate(() => window.told)).toEqual([{ reason: "reload" }, { running: RUNNING, latest: NEXT }]);
  await expect(page.locator("#viewer")).toContainText("Loading the new version");

  await page.evaluate(async () => {
    await window.__host.open({});
  });
  await page.route("**/version.json", (route) => route.fulfill({ status: 200, body: "<html>" }));
  const code = await page.evaluate(() => window.__host.session.updates.reload().then(() => "", (error) => error.message));
  expect(code).not.toBe("");
  await expect(page.locator(".viewport-area").first()).toBeVisible();
});

test("a host that names the version and keeps its folder: the old files are not fetched again", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(async (next) => {
    await window.__host.open({ updates: { latest: () => next, reload: () => void (window.reloaded = true) } });
    await window.__host.session.updates.check();
  }, NEXT);
  const files = ["src/start.js", "src/index.js"];
  let version = RUNNING;
  await page.route("**/version.json", (route) => route.fulfill({ json: { version, files } }));
  const asked = [];
  page.on("request", (request) => asked.push(new URL(request.url()).pathname));
  await page.evaluate(() => window.__host.session.updates.reload());
  expect(await page.evaluate(() => window.reloaded)).toBe(true);
  expect(asked.filter((name) => name.endsWith(".js"))).toEqual([]);

  version = NEXT; // the same folder, with the new files
  await page.evaluate(async (next) => {
    await window.__host.open({ updates: { latest: () => next, reload: () => {} } });
    await window.__host.session.updates.check();
  }, NEXT);
  asked.length = 0;
  await page.evaluate(() => window.__host.session.updates.reload());
  for (const file of files) expect(asked.some((name) => name.endsWith(`/${file}`)), file).toBe(true);
});

test.describe("on a server that gets a newer version", () => {
  let tmp;
  let next;
  test.beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-updates-"));
    next = nextViewer(path.join(tmp, "viewer"));
  });
  test.afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // The same addresses for both versions, all in the browser's cache.
  test("the package: every script, worker and the wasm module are the new ones", async ({ page, consoleErrors }, info) => {
    test.setTimeout(90000);
    const { buildPackage } = await import("../../scripts/build-package.mjs");
    const dirs = [info.outputPath("old"), info.outputPath("new")];
    await buildPackage({ out: path.join(dirs[0], "viewer") });
    await buildPackage({ root: next, out: path.join(dirs[1], "viewer") });
    const html = '<!DOCTYPE html><title>host</title><style>html,body,#viewer{height:100%;margin:0}</style><div id="viewer"></div><script type="module" src="host.js"></script>';
    const js = 'import { mount } from "./viewer/index.js"; window.session = await mount(document.getElementById("viewer"), {});';
    for (const dir of dirs) {
      fs.writeFileSync(path.join(dir, "index.html"), html);
      fs.writeFileSync(path.join(dir, "host.js"), js);
    }
    const site = { dir: dirs[0] };
    const server = await serve(site);
    consoleErrors.allowOrigin(server.origin);
    try {
      await page.goto(`${server.origin}/`);
      await page.waitForFunction(() => window.session);
      expect(await page.evaluate(async () => (await window.session.updates.check()).isNewer)).toBe(false);
      site.dir = dirs[1];
      await page.reload();
      await page.waitForFunction(() => window.session);
      expect(await page.evaluate(() => window.session.updates.running), "a plain reload has the cached files").toBe(RUNNING);
      await page.evaluate(() => window.session.updates.check());
      server.asked.length = 0;
      await icon(page).click();
      await Promise.all([page.waitForEvent("load"), page.locator("#dv-update-reload").click()]);
      await page.waitForFunction(() => window.session);
      expect(await page.evaluate(() => window.session.updates.running)).toBe(NEXT);
      const { files } = JSON.parse(fs.readFileSync(path.join(dirs[1], "viewer/version.json"), "utf8"));
      expect(files.filter((file) => !server.asked.includes(`/viewer/${file}`))).toEqual([]);
      for (const part of ["dcmnorm_wasm_bg.wasm", "decode-worker.js", "viewer.css"]) expect(files.some((file) => file.endsWith(part)), part).toBe(true);
      expect(await page.evaluate(async () => (await window.session.updates.check()).isNewer)).toBe(false);
      await expect(icon(page)).toBeHidden();
    } finally {
      await server.close();
    }
  });

  test("the built site: past its service worker, and another window keeps its own build", async ({ page, context, consoleErrors }, info) => {
    test.setTimeout(90000);
    const { buildSite } = await import("../../scripts/build-site.mjs");
    const dirs = [info.outputPath("old"), info.outputPath("new")];
    const old = buildSite({ out: dirs[0] });
    buildSite({ root: next, out: dirs[1] });
    const site = { dir: dirs[0] };
    const server = await serve(site);
    consoleErrors.allowOrigin(server.origin);
    const started = (p) => p.waitForFunction(() => window.DcmnormViewer && window.DcmnormViewer.session && window.DcmnormViewer.session.updates);
    const running = (p) => p.evaluate(() => window.DcmnormViewer.session.updates.running);
    try {
      await page.goto(`${server.origin}/`);
      await started(page);
      await page.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
      const other = await context.newPage();
      await other.goto(`${server.origin}/`);
      await started(other);
      site.dir = dirs[1];
      await page.reload();
      await started(page);
      expect(await running(page), "the worker still gives the old build").toBe(RUNNING);
      await page.evaluate(() => window.DcmnormViewer.session.updates.check());
      await icon(page).click();
      await Promise.all([page.waitForEvent("load"), page.locator("#dv-update-reload").click()]);
      await started(page);
      expect(await running(page)).toBe(NEXT);
      // The server has nothing of the old build any more.
      const file = old.files.find((name) => name.endsWith("movie-worker.js"));
      expect(await other.evaluate(async (name) => (await fetch(name)).status, file)).toBe(200);
      await other.close();
    } finally {
      await server.close();
    }
  });

  test("a version that doesn't come is said, and nothing is loaded again by itself", async ({ page, consoleErrors }, info) => {
    test.setTimeout(60000);
    const { buildSite } = await import("../../scripts/build-site.mjs");
    const dir = info.outputPath("old");
    buildSite({ out: dir });
    const server = await serve({ dir });
    consoleErrors.allowOrigin(server.origin);
    try {
      await page.goto(`${server.origin}/`);
      fs.writeFileSync(path.join(dir, "version.json"), JSON.stringify({ version: NEXT }));
      const check = () => icon(page).click(); // it comes by itself, some seconds after the start
      await check();
      await Promise.all([page.waitForEvent("load"), page.locator("#dv-update-reload").click()]);
      let loads = 0;
      page.on("load", () => (loads += 1));
      await check();
      await expect(menu(page)).toContainText("the server still gave this version");
      await page.waitForTimeout(1000);
      expect(loads).toBe(0);
    } finally {
      await server.close();
    }
  });
});
