const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// The DICOMweb and Cloud Storage sources of the start screen (src/sources), over servers of the test's own: no request leaves the machine.
const module = (name) => import(path.join(__dirname, name));
const CSP = (origins) => [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", `connect-src 'self' ${origins.join(" ")}`, "img-src 'self' blob: data:", "media-src blob:",
  "worker-src 'self' blob:", "style-src 'self'", "font-src 'self' data:", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join("; ");

const HEADERS = { "access-control-allow-origin": "*", "access-control-allow-headers": "accept, range" };
async function routed(page, consoleErrors, origin, answer) {
  consoleErrors.allowOrigin(origin);
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: HEADERS });
    const { status, type, body } = await answer(request.url(), request.headers());
    return route.fulfill({ status, headers: HEADERS, ...(type ? { contentType: type } : {}), body: body === null ? "" : typeof body === "string" ? body : Buffer.from(body) });
  });
}
// make: a function in the page that gives the source, from the sources' module.
const mounted = (page, make) => page.evaluate(async (text) => {
  const host = window.__host;
  const { mount } = await import(host.module);
  const sources = await import(new URL("./sources/index.js", new URL(host.module, location.href)).href);
  const source = new Function("sources", `return (${text})(sources)`)(sources);
  host.session = await mount(document.getElementById("viewer"), { startScreen: { sources: ["files", source] } });
  host.session.opened.catch(() => {});
}, String(make));
const open = async (page, name) => page.locator("#viewer .local-start-actions").getByRole("button", { name }).click();
const picture = (page) => expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", "full", { timeout: 20000 });
const credit = (page) => page.locator("#viewer .dv-credit").first();
const status = (page) => page.locator("#viewer .dv-search-status").first();
const rows = (page) => page.locator("#viewer .dv-search-row");
const EVAL = (csp) => csp.replace("'wasm-unsafe-eval'", "'unsafe-eval'"); // for mounted()'s own function

test("an open DICOMweb server is searched, and a study of it opens", async ({ page, consoleErrors }) => {
  const { dicomwebServer } = await module("../dicomweb-server.mjs");
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const service = dicomwebServer([syntheticStudy(1), syntheticStudy(2)]);
  await routed(page, consoleErrors, "https://pacs.example", service.answer);
  await hostPage(page, { csp: EVAL(CSP(["https://pacs.example"])) });
  await mounted(page, ({ dicomweb }) => dicomweb({ url: "https://pacs.example/dicom-web/", name: "Test PACS" }));
  await open(page, "Test PACS");
  await expect(rows(page)).toHaveCount(2);
  await page.getByLabel("Patient name").fill("nobody");
  await page.keyboard.press("Enter");
  await expect(status(page)).toHaveText("No study was found.");
  await page.getByLabel("Patient name").fill("");
  await page.keyboard.press("Enter");
  await rows(page).first().click();
  await picture(page);
  await expect(credit(page)).toHaveText("Test PACS");
});

test("the slides of a server that gives only whole files: their thumbnails are there before the first large level", async ({ page, consoleErrors }) => {
  test.setTimeout(60000);
  const { dicomwebServer } = await module("../dicomweb-server.mjs");
  const K = await module("../storage-kit.mjs");
  const slides = [1, 2, 3, 4, 5].map((series) => K.F.syntheticSlide(K.wasm, { columns: 2048, rows: 1536, tile: 256, levels: [1, 4, 16], series }).map(({ bytes }) => K.objectOf(bytes)));
  const service = dicomwebServer([{ studyUid: slides[0][0].study, objects: slides.flat() }]);
  const large = slides.map(([base]) => `/instances/${base.sop}`);
  let give;
  const isSeen = new Promise((resolve) => { give = resolve; });
  await routed(page, consoleErrors, "https://pacs.example", async (url, headers) => {
    if (large.some((sop) => url.endsWith(sop))) await isSeen;
    return service.answer(url, headers);
  });
  await hostPage(page, { csp: EVAL(CSP(["https://pacs.example"])) });
  await mounted(page, ({ dicomweb }) => dicomweb({ url: "https://pacs.example/dicom-web/", name: "Test PACS" }));
  await open(page, "Test PACS");
  await rows(page).first().click();
  await expect(page.locator("#viewer .thumb-item .series-thumb-media img")).toHaveCount(5, { timeout: 20000 });
  give();
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].slideViewport?.isDrawn === true), { timeout: 30000 }).toBe(true);
});

test("the reader types a server's address; one that asks for a sign-in is said to", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/status of 401/);
  const { dicomwebServer } = await module("../dicomweb-server.mjs");
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const isOpen = dicomwebServer([syntheticStudy(1)]);
  const closed = dicomwebServer([syntheticStudy(1)], { root: "https://closed.example/rs", isClosed: true });
  await routed(page, consoleErrors, "https://pacs.example", isOpen.answer);
  await routed(page, consoleErrors, "https://closed.example", closed.answer);
  await hostPage(page, { csp: EVAL(CSP(["https:"])) });
  await mounted(page, ({ dicomweb }) => dicomweb());
  await open(page, "DICOMweb server");
  const address = page.getByLabel("Address of the DICOMweb server");
  await address.fill("https://closed.example/rs");
  await page.keyboard.press("Enter");
  await expect(status(page)).toHaveText("You may not read this from closed.example (HTTP 401)");
  await address.fill("https://pacs.example/dicom-web/studies");
  await address.press("Enter");
  await rows(page).click();
  await picture(page);
  await expect(credit(page)).toHaveText("pacs.example");
});

test("Cloud Storage: a public bucket's folders, and the study in one of them", async ({ page, consoleErrors }) => {
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const { gcs } = await module("../../src/sources/index.js");
  consoleErrors.allow(/status of 404/);
  const study = syntheticStudy(1);
  const files = new Map([["readme.txt", new TextEncoder().encode("x".repeat(300))], ...study.objects.map((o, i) => [`ct/one/${i}.dcm`, o.bytes])]);
  await routed(page, consoleErrors, gcs.connect[0], (address, headers) => {
    const url = new URL(address);
    const [, bucket, name] = /^\/storage\/v1\/b\/([^/]+)\/o(?:\/([^/]+))?$/.exec(url.pathname);
    if (bucket !== "open-bucket") return { status: 404, type: "text/plain", body: "none" };
    if (name) {
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(headers.range || "") || [null, 0, Infinity];
      return { status: headers.range ? 206 : 200, type: "application/dicom", body: files.get(decodeURIComponent(name)).slice(Number(from), Number(to) + 1) };
    }
    const prefix = url.searchParams.get("prefix");
    const own = [...files.keys()].filter((file) => file.startsWith(prefix));
    const isDeep = (file) => url.searchParams.has("delimiter") && file.slice(prefix.length).includes("/");
    const items = own.filter((file) => !isDeep(file)).map((file) => ({ name: file, size: String(files.get(file).length), md5Hash: file }));
    const prefixes = [...new Set(own.filter(isDeep).map((file) => `${prefix}${file.slice(prefix.length).split("/")[0]}/`))];
    return { status: 200, type: "application/json", body: JSON.stringify({ items, prefixes }) };
  });
  await hostPage(page, { csp: EVAL(CSP(gcs.connect)) });
  await mounted(page, ({ gcs: source }) => source());
  await open(page, "Cloud Storage");
  const address = page.getByLabel("Bucket or folder");
  await address.fill("not a bucket");
  await page.keyboard.press("Enter");
  await expect(status(page)).toHaveText("That is no address of a bucket");
  await address.fill("https://console.cloud.google.com/storage/browser/open-bucket/ct%");
  await page.keyboard.press("Enter");
  await expect(status(page)).toHaveText("That is no address of a bucket");
  await address.fill("gs://other-bucket");
  await page.keyboard.press("Enter");
  await expect(status(page)).toHaveText("There is no such bucket (HTTP 404)");
  await address.fill("gs://open-bucket");
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveText([/^ct\//, /^readme.txt/]);
  await rows(page).first().click();
  await expect(rows(page)).toHaveText([/^one\//]);
  await page.getByRole("button", { name: "Open the studies in this folder" }).click();
  await picture(page);
  await expect(credit(page)).toHaveText("Cloud Storage: open-bucket");
});
