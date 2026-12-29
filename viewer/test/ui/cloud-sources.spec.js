const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// The DICOMweb, Cloud Healthcare API and Cloud Storage sources of the start screen (src/sources), and Google's sign-in (src/sources/google/sign-in.js), over
// servers of the test's own: no request leaves the machine.
const module = (name) => import(path.join(__dirname, name));
const STORE = "projects/p/locations/us/datasets/d/dicomStores/s";
const HEALTH = "https://healthcare.googleapis.com";
const CSP = (origins) => [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com/gsi/client", `connect-src 'self' ${origins.join(" ")}`, "img-src 'self' blob: data:", "media-src blob:",
  "worker-src 'self' blob:", "style-src 'self'", "font-src 'self' data:", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join("; ");

// Google's script as far as the sign-in uses it: window.__google says what the reader does in the popup.
const GSI = `window.__google = { asked: [], answers: "yes", tokens: 0 };
window.google = { accounts: { oauth2: {
  hasGrantedAllScopes: (answer, ...scopes) => scopes.every((scope) => answer.scope.split(" ").includes(scope)),
  initTokenClient: (given) => ({ requestAccessToken() {
    const { answers } = window.__google;
    window.__google.asked.push({ client: given.client_id, scope: given.scope, hint: given.login_hint });
    setTimeout(() => {
      if (answers === "closed") return given.error_callback({ type: "popup_closed" });
      window.__google.tokens += 1;
      given.callback({ access_token: "token-" + window.__google.tokens, expires_in: "3599", scope: answers === "less" ? "" : given.scope });
    }, 5);
  } }),
} } };`;

const HEADERS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, accept, range" };
async function routed(page, consoleErrors, origin, answer) {
  consoleErrors.allowOrigin(origin);
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: HEADERS });
    const { status, type, body } = answer(request.url(), request.headers());
    return route.fulfill({ status, headers: HEADERS, ...(type ? { contentType: type } : {}), body: body === null ? "" : typeof body === "string" ? body : Buffer.from(body) });
  });
}
const withGoogle = async (page, consoleErrors) => {
  consoleErrors.allowOrigin("https://accounts.google.com");
  const asked = [];
  await page.route("https://accounts.google.com/**", (route) => (asked.push(route.request().url()), route.fulfill({ contentType: "text/javascript", body: GSI })));
  return asked;
};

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

test("an open DICOMweb server is searched, and a study of it opens with no sign-in", async ({ page, consoleErrors }) => {
  const { dicomwebServer } = await module("../dicomweb-server.mjs");
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const service = dicomwebServer([syntheticStudy(1), syntheticStudy(2)]);
  await routed(page, consoleErrors, "https://pacs.example", service.answer);
  await hostPage(page, { csp: EVAL(CSP(["https://pacs.example"])) });
  await mounted(page, ({ dicomweb }) => dicomweb({ url: "https://pacs.example/dicom-web/", name: "Test PACS" }));
  await open(page, "Search the Test PACS...");
  await expect(rows(page)).toHaveCount(2);
  await page.getByLabel("Patient name").fill("nobody");
  await page.keyboard.press("Enter");
  await expect(status(page)).toHaveText("No study was found.");
  await page.getByLabel("Patient name").fill("");
  await page.keyboard.press("Enter");
  await rows(page).first().click();
  await picture(page);
  await expect(credit(page)).toHaveText("Test PACS");
  expect(service.tokens.every((token) => token === null)).toBe(true);
});

test("the Healthcare API: Google's script is asked for with the source, a refused sign-in is said, and a store is chosen", async ({ page, consoleErrors }) => {
  const { dicomwebServer } = await module("../dicomweb-server.mjs");
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const service = dicomwebServer([syntheticStudy(1)], { root: `${HEALTH}/v1/${STORE}/dicomWeb`, token: "token-2" });
  const lists = { locations: ["projects/p/locations/eu", "projects/p/locations/us"], datasets: ["projects/p/locations/us/datasets/d"], dicomStores: [STORE] };
  await routed(page, consoleErrors, HEALTH, (url, headers) => {
    const name = new URL(url).pathname.split("/").pop();
    if (!lists[name] || url.includes("/dicomWeb")) return service.answer(url, headers);
    if (headers.authorization !== "Bearer token-2") return { status: 401, type: "text/plain", body: "no" };
    return { status: 200, type: "application/json", body: JSON.stringify({ [name]: lists[name].map((one) => ({ name: one, locationId: one })) }) };
  });
  const asked = await withGoogle(page, consoleErrors);
  await hostPage(page, { csp: EVAL(CSP([HEALTH])) });
  await mounted(page, ({ healthcare, googleSignIn }) => healthcare({ signIn: googleSignIn({ clientId: "client.example" }) }));
  expect(asked).toEqual([]);
  await open(page, "Search the Cloud Healthcare API...");
  const signIn = page.getByRole("button", { name: "Sign in with Google" });
  await expect(signIn).toBeVisible();
  await page.waitForFunction(() => window.__google);
  await page.evaluate(() => (window.__google.answers = "closed"));
  await signIn.click();
  await expect(status(page)).toHaveText("The sign-in didn't work. (The sign-in window was closed)");
  await page.evaluate(() => (window.__google.answers = "less"));
  await signIn.click();
  await expect(status(page)).toHaveText("The sign-in didn't work. (Access wasn't given)");
  await page.evaluate(() => (window.__google.answers = "yes"));
  await signIn.click();
  await page.getByLabel("Google Cloud project").fill("p");
  await page.keyboard.press("Enter");
  await expect(signIn).toBeHidden();
  await page.getByLabel("Location").selectOption({ label: "us" });
  await expect(page.getByLabel("DICOM store")).toHaveValue(STORE); // the only one there is
  await rows(page).click();
  await picture(page);
  expect((await page.evaluate(() => window.__google.asked)).at(-1)).toEqual({ client: "client.example", scope: "https://www.googleapis.com/auth/cloud-healthcare" });
});

test("a sign-in that has ended while a study is open: the status bar asks, and the rest comes after it", async ({ page, consoleErrors }) => {
  const { dicomwebServer } = await module("../dicomweb-server.mjs");
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const service = dicomwebServer([syntheticStudy(1)], { root: `${HEALTH}/v1/${STORE}/dicomWeb`, token: "token-1" });
  consoleErrors.allow(/status of 401/);
  // Over once the study's list is there.
  await routed(page, consoleErrors, HEALTH, (url, headers) => {
    if (url.includes("/instances/") && service.token === "token-1") service.token = "token-2";
    return service.answer(url, headers);
  });
  await withGoogle(page, consoleErrors);
  await hostPage(page, { csp: EVAL(CSP([HEALTH])) });
  await mounted(page, ({ healthcare, googleSignIn }) => healthcare({ store: "projects/p/locations/us/datasets/d/dicomStores/s", signIn: googleSignIn({ clientId: "c" }) }));
  await open(page, "Search the s...");
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await rows(page).click();
  await expect(credit(page)).toContainText("Your sign-in has ended.");
  await credit(page).getByRole("button", { name: "Sign in again" }).click();
  await picture(page);
  await expect(credit(page)).toHaveText("s");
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
  await open(page, "Open from Cloud Storage...");
  const address = page.getByLabel("Bucket or folder");
  await address.fill("not a bucket");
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
