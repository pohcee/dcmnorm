const path = require("node:path");
const { test, expect } = require("./fixtures");

// The Imaging Data Commons on the viewer's own page (src/sources/idc, docs/viewer.md), over an archive of the test's (idc-archive.mjs) that answers in the
// place of the real services. The page is as `build-site.mjs --idc` makes it, so its policy is the published one's.
test.use({ serviceWorkers: "block" }); // the built site's would answer in the place of page.route
const PAGE = () => `${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`;
const panes = (page) => page.locator("#viewport-grid .viewport-pane");
const credit = (page) => page.locator("#viewer .dv-credit").first();
const module = (name) => import(path.join(__dirname, name));

async function withArchive(page, consoleErrors, { studies, isOn = true, ...options } = {}) {
  const { withIdc } = await module("../../scripts/build-site.mjs");
  const { idc } = await module("../../src/sources/index.js");
  const service = (await module("../idc-archive.mjs")).archive(studies, options);
  if (isOn) {
    await page.route((url) => url.origin + url.pathname === PAGE(), async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: withIdc(await response.text()) });
    });
  }
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  for (const origin of idc.connect) {
    consoleErrors.allowOrigin(origin);
    await page.route(`${origin}/**`, async (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      const { status, type, body } = service.answer(request.url(), { body: request.postData(), range: request.headers().range });
      return route.fulfill({ status, headers, contentType: type, body: typeof body === "string" ? body : Buffer.from(body) });
    });
  }
  return service;
}
const picture = (page) => expect(panes(page).first()).toHaveAttribute("data-picture", "full", { timeout: 20000 });
const web = (page, name = "Open from the web") => page.getByRole("button", { name });
const search = async (page, name) => {
  await web(page, name).click();
  await page.getByRole("menuitem", { name: "Imaging Data Commons" }).click();
};
const synthetic = async () => [(await module("../../src/testing/synthetic.js")).syntheticStudy(1)];

test("a study is searched for and opened, and the page says where it is from", async ({ page, consoleErrors }) => {
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const studies = [syntheticStudy(1), syntheticStudy(2, { description: "LIVER" })];
  const service = await withArchive(page, consoleErrors, { studies });
  await page.goto(PAGE());
  await search(page);
  const results = page.locator("#viewer [data-study]");
  await expect(results).toHaveCount(2);
  await expect(page.getByLabel("Collection").locator("option")).toHaveText(["All collections", "Synthetic Collection"]);
  await expect(results.first()).toContainText("Synthetic Collection");
  await page.getByRole("searchbox", { name: "Search for" }).fill("liver");
  await page.keyboard.press("Enter");
  await expect(results).toHaveCount(1);
  await expect(results).toHaveAttribute("data-study", studies[1].studyUid);
  await results.click();
  await picture(page);
  await expect(credit(page)).toContainText("Imaging Data Commons: synthetic_collection");
  await expect(credit(page)).toContainText("CC BY 4.0");
  await expect(credit(page).getByRole("link", { name: "10.5072/synthetic" })).toHaveAttribute("href", "https://doi.org/10.5072/synthetic");
  await expect(page.locator("#local-start")).toBeHidden();
  await expect(page.locator("#viewer .dv-brand-subtitle")).toBeHidden();
  // All of it comes, and nothing of the other one.
  const read = () => new Set(service.asked.filter((asked) => asked.startsWith("read")).map((asked) => asked.split(" ")[1]));
  await expect.poll(() => read().size, { timeout: 20000 }).toBe(studies[1].objects.length);
  await expect(page.locator("#arrival-status")).toBeHidden({ timeout: 20000 });
});

test("a link opens one series of a study", async ({ page, consoleErrors }) => {
  const [study] = await synthetic();
  await withArchive(page, consoleErrors, { studies: [study] });
  await page.goto(`${PAGE()}?idc=${study.studyUid}&series=${study.single.series}`, { waitUntil: "load" });
  await expect.poll(() => panes(page).allInnerTexts(), { timeout: 20000 }).toEqual([expect.stringContaining("SERIES 3")]);
  await expect(credit(page)).toContainText("synthetic_collection");
  await page.locator("#local-btn-open").click();
  await expect(page).toHaveURL(PAGE());
  await expect(web(page)).toBeVisible();
});

test("a pasted link opens; a study that isn't there is said so, and the search is there again", async ({ page, consoleErrors }) => {
  const [study] = await synthetic();
  await withArchive(page, consoleErrors, { studies: [study] });
  await page.goto(`${PAGE()}?lang=es`);
  await search(page, "Abrir desde la web");
  const field = page.getByRole("searchbox", { name: "Buscar" });
  await field.fill("1.2.3.4");
  await field.press("Enter");
  await expect(page.locator("#local-start-message")).toContainText("Imaging Data Commons no tiene ese estudio");
  await expect(field).toHaveValue("1.2.3.4");
  await field.fill(`https://viewer.imaging.datacommons.cancer.gov/v3/viewer/?StudyInstanceUIDs=${study.studyUid}`);
  await field.press("Enter");
  await picture(page);
});

test("a large segmentation waits for its button", async ({ page, consoleErrors }) => {
  const kit = await module("../idc-archive.mjs");
  const [ct, seg] = [kit.image(1, 1, 1), kit.asModality(kit.image(1, 2, 1), "SEG")];
  const service = await withArchive(page, consoleErrors, { studies: [{ studyUid: ct.study, objects: [ct, seg] }], sizes: { [seg.series]: 93e6 } });
  await page.goto(`${PAGE()}?idc=${ct.study}`, { waitUntil: "load" });
  await picture(page);
  const isAsked = () => service.asked.some((asked) => asked === `list ${seg.series}`);
  expect(isAsked()).toBe(false);
  await credit(page).getByText("Large series not loaded: 1").click();
  await credit(page).getByRole("button", { name: "Load SEG SERIES 2 (93 MB)" }).click();
  await expect(credit(page).getByText("Large series not loaded")).toHaveCount(0);
  await expect.poll(isAsked).toBe(true);
});

test("a search that fails is said so, and may be tried again", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/status of 403/);
  const service = await withArchive(page, consoleErrors);
  service.fail(/^sql/, 403);
  await page.goto(PAGE());
  await search(page);
  await expect(page.locator(".dv-search-status")).toHaveText("The Imaging Data Commons didn't answer (HTTP 403)");
  service.fail(/^sql/, null);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator("#viewer [data-study]")).toHaveCount(1);
});

test("a page that isn't built for it neither offers it nor asks for a study", async ({ page }) => {
  await page.goto(`${PAGE()}?idc=1.2.3.4`);
  await expect(page.locator("#local-start .page-samples")).toBeVisible();
  await expect(web(page)).toHaveCount(0);
});

test("a study whose files are listed in any order opens with the largest series first, each once, at its first image", async ({ page, consoleErrors }) => {
  const { image } = await module("../idc-archive.mjs");
  // Of each series the last image is the first one in the bucket's list.
  const counts = { 1: 6, 2: 30, 3: 12, 4: 20 };
  const objects = Object.entries(counts).flatMap(([series, n]) => Array.from({ length: n }, (_, i) => image(1, Number(series), ((i * 7 + n - 1) % n) + 1)));
  await withArchive(page, consoleErrors, { studies: [{ studyUid: objects[0].study, objects }] });
  await page.goto(`${PAGE()}?idc=${objects[0].study}`, { waitUntil: "load" });
  await picture(page);
  await expect(page.locator("#arrival-status")).toBeHidden({ timeout: 30000 });
  const shown = await page.evaluate(() => DV.viewportGrid.controllers.map((c) => [c.selectedSeries && Number(c.selectedSeries.seriesNumber), c.selectedSeriesImageIndex]));
  expect(shown).toEqual([[2, 0], [4, 0], [3, 0], [1, 0]].slice(0, shown.length));
  await expect(page.locator("#btn-documents")).toBeHidden();
});
