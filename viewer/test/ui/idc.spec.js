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

test("reads to watch are listed over the search, and an address opens a study with one playing", async ({ page, consoleErrors }) => {
  test.setTimeout(90000);
  const studies = await synthetic();
  await withArchive(page, consoleErrors, { studies });
  await page.goto(PAGE());
  await search(page);
  const reads = page.locator("#viewer [data-read]");
  await expect(reads).toHaveCount(2);
  await expect(reads.first()).toContainText("4D CT of the lung");
  await expect(reads.first()).toContainText("8 steps");
  await page.goto(`${PAGE()}?idc=${studies[0].studyUid}&read=4d-lung-ct`); // which waits for a scan over time, and does without
  await expect(page.locator("#reading-status")).toContainText("1 of", { timeout: 40000 });
  expect(await page.evaluate(() => DcmnormViewer.session.reading.state().autoplay)).toBe("playing");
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

// A slide as the archive has them: JPEG tiles, and no table that says where in the file they are. 768 tiles at the base.
// The smallest level is as large as a real one, so that the first bytes that are read to list it aren't all of it.
async function slideStudy(slides = 1) {
  const K = await module("../storage-kit.mjs");
  const spansOf = (bytes) => K.wasm.indexFrames({ size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length) }, {}).spans;
  const objects = Array.from({ length: slides }, (_, i) => K.F.syntheticSlide(K.wasm, { columns: 8192, rows: 6144, tile: 256, levels: [1, 4, 16], series: i + 1 })).flat()
    .map(({ bytes }) => K.F.withOffsetTables(K.wasm, K.wasm.transcode(bytes, "1.2.840.10008.1.2.4.50"), { table: "none" }))
    .map((bytes) => K.objectOf(spansOf(bytes).length > 8 ? bytes : padded(bytes, spansOf(bytes), 100000)));
  // The content of each tile's item.
  const frames = ({ bytes }, k) => {
    const spans = spansOf(bytes);
    return bytes.slice(Number(spans[2 * k]) + 8, Number(spans[2 * k]) + Number(spans[2 * k + 1]));
  };
  return { studies: [{ studyUid: objects[0].study, objects }], frames };
}
// The file with zeros after each frame's JPEG, `length` bytes an item.
function padded(bytes, spans, length) {
  const items = Array.from({ length: spans.length / 2 }, (_, k) => {
    const item = Buffer.alloc(8 + length);
    item.set(bytes.subarray(Number(spans[2 * k]), Number(spans[2 * k]) + Number(spans[2 * k + 1])));
    item.writeUInt32LE(length, 4);
    return item;
  });
  return new Uint8Array(Buffer.concat([bytes.subarray(0, Number(spans[0])), ...items, Buffer.from("feffdde000000000", "hex")]));
}
const isSharp = (page) => expect.poll(() => page.evaluate(() => window.DV?.viewportGrid?.controllers[0]?.slideViewport?.isDrawn === true), { timeout: 60000 }).toBe(true);
const framesOf = (service) => service.asked.filter((asked) => asked.startsWith("frames "));

test("a slide's tiles come by their number from the DICOMweb service, some in each request", async ({ page, consoleErrors }) => {
  test.setTimeout(120000);
  const slide = await slideStudy();
  const service = await withArchive(page, consoleErrors, slide);
  await page.goto(`${PAGE()}?idc=${slide.studies[0].studyUid}`);
  await isSharp(page);
  const [base] = slide.studies[0].objects;
  // Nothing of the finest level while the whole slide is seen.
  expect(framesOf(service).filter((asked) => asked.includes(` ${base.sop} `))).toEqual([]);
  service.asked.length = 0;
  await page.evaluate(() => window.DV.viewportGrid.activeController.setZoomToNativeMultiple(1));
  await expect.poll(() => framesOf(service).some((asked) => asked.includes(` ${base.sop} `))).toBe(true);
  await isSharp(page);
  const tiles = framesOf(service).flatMap((asked) => asked.split(" ")[2].split(","));
  expect(framesOf(service).length).toBeLessThan(tiles.length / 2);
  expect(service.asked.length).toBeLessThan(100);
  await expect(credit(page)).not.toContainText("limit");
});

test("every slide of a study has its thumbnail, also those that no pane shows", async ({ page, consoleErrors }) => {
  test.setTimeout(120000);
  const slides = await slideStudy(4);
  const service = await withArchive(page, consoleErrors, slides);
  await page.goto(`${PAGE()}?idc=${slides.studies[0].studyUid}`);
  await expect(page.locator("#viewer .thumb-item .series-thumb-media img")).toHaveCount(4, { timeout: 30000 });
  await isSharp(page);
  // One tile of its smallest level for each.
  const smallest = slides.studies[0].objects.filter((_, i) => i % 3 === 2);
  for (const { sop } of smallest) expect(framesOf(service).some((asked) => asked.startsWith(`frames ${sop} 1`))).toBe(true);
});

test("the service's daily limit: said once, and the slide is read from the bucket", async ({ page, consoleErrors }) => {
  test.setTimeout(120000);
  const slide = await slideStudy();
  const service = await withArchive(page, consoleErrors, slide);
  consoleErrors.allow(/429/);
  service.fail(/^frames/, 429);
  await page.goto(`${PAGE()}?idc=${slide.studies[0].studyUid}`);
  await isSharp(page);
  await page.evaluate(() => window.DV.viewportGrid.activeController.setZoomToNativeMultiple(1));
  await expect(credit(page).getByRole("status")).toHaveText("The daily limit of the Imaging Data Commons for slides is reached. Details load slowly.");
  await isSharp(page);
  // What was asked for before the first refusal came, and nothing after it.
  expect(framesOf(service).length).toBeLessThan(5);
  expect(service.asked.some((asked) => asked.startsWith("read "))).toBe(true);
});

test("images that aren't slides are never asked of the DICOMweb service", async ({ page, consoleErrors }) => {
  const [study] = await synthetic();
  const service = await withArchive(page, consoleErrors, { studies: [study] });
  await page.goto(`${PAGE()}?idc=${study.studyUid}`);
  await picture(page);
  await expect(page.locator("#arrival-status")).toBeHidden({ timeout: 20000 });
  expect(framesOf(service)).toEqual([]);
});

test("a study that is opened from the search has its address: it opens it again, and Open... leads to the start screen", async ({ page, consoleErrors }) => {
  const [study] = await synthetic();
  await withArchive(page, consoleErrors, { studies: [study] });
  await page.goto(`${PAGE()}?lang=es`);
  await search(page, "Abrir desde la web");
  const field = page.getByRole("searchbox", { name: "Buscar" });
  await field.fill("1.2.3.4");
  await field.press("Enter");
  await expect(page.locator("#local-start-message")).toContainText("no tiene ese estudio");
  await expect(page).toHaveURL(`${PAGE()}?lang=es`);
  await field.fill(`https://x.org/?idc=${study.studyUid}&series=${study.single.series}`);
  await field.press("Enter");
  const address = `${PAGE()}?lang=es&idc=${study.studyUid}&series=${study.single.series}`;
  await expect(page).toHaveURL(address, { timeout: 20000 });
  await page.reload();
  await expect.poll(() => panes(page).allInnerTexts(), { timeout: 20000 }).toEqual([expect.stringContaining("SERIES 3")]);
  await expect(page).toHaveURL(address);
  await page.locator("#local-btn-open").click();
  await expect(page).toHaveURL(`${PAGE()}?lang=es`);
  await search(page, "Abrir desde la web");
  await page.locator("#viewer [data-study]").click();
  await expect(page).toHaveURL(`${PAGE()}?lang=es&idc=${study.studyUid}`, { timeout: 20000 });
  await picture(page);
  await page.locator("#local-btn-open").click();
  await expect(page).toHaveURL(`${PAGE()}?lang=es`);
  await expect(web(page, "Abrir desde la web")).toBeVisible();
});

test("a study of several sources lists them with their series; a slide's link leads to its collection's page", async ({ page, consoleErrors }) => {
  const kit = await module("../idc-archive.mjs");
  const [ct, seg, other, sm] = [kit.image(1, 1, 1), kit.asModality(kit.image(1, 2, 1), "SEG"), kit.asModality(kit.image(1, 3, 1), "SEG"), kit.image(2, 1, 1)];
  const slide = { ...sm, ...kit.asModality(sm, "SM") };
  const service = await withArchive(page, consoleErrors, {
    studies: [{ studyUid: ct.study, objects: [ct, seg, other] }, { studyUid: slide.study, objects: [slide] }],
    sources: { [seg.series]: { analysis_result_id: "organs", source_DOI: "10.5072/organs" }, [other.series]: { analysis_result_id: "lesions", source_DOI: "no doi", license_short_name: "CC BY-NC 4.0" } },
    titles: { organs: "Organs of the synthetic collection" },
  });
  await page.goto(`${PAGE()}?idc=${ct.study}`, { waitUntil: "load" });
  await picture(page);
  await expect(credit(page).getByRole("link").first()).toHaveAttribute("href", `https://viewer.imaging.datacommons.cancer.gov/v3/viewer/?StudyInstanceUIDs=${ct.study}`);
  const summary = credit(page).getByText("Sources: 3");
  await summary.focus();
  await page.keyboard.press("Enter");
  const items = credit(page).locator(".dv-credit-sources .dv-credit-list > li");
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toHaveText(/^Synthetic Collection.*10\.5072\/synthetic.*CC BY 4\.0.*SERIES 1$/);
  await expect(items.nth(1)).toHaveText(/^Organs of the synthetic collection.*SEG SERIES 2$/);
  await expect(items.nth(1).getByRole("link")).toHaveAttribute("href", "https://doi.org/10.5072/organs");
  await expect(items.nth(2)).toHaveText(/^lesions.*CC BY-NC 4\.0.*SEG SERIES 3$/);
  await expect(items.nth(2).getByRole("link")).toHaveCount(0);
  for (const size of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    const list = credit(page).locator(".dv-credit-sources .dv-credit-list");
    await expect.poll(() => list.evaluate((el) => {
      const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
      const at = document.elementFromPoint(left + width / 2, top + height / 2);
      return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight && el.contains(at);
    }), `the list at ${size.width}`).toBe(true);
  }
  // The study is there without the titles, by the ids.
  service.fail(/^sql SELECT (collection_id|analysis_result_id),/, 403);
  consoleErrors.allow(/status of 403/);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.reload();
  await credit(page).getByText("Sources: 3").click();
  await expect(items.nth(0)).toContainText("synthetic_collection");
  await page.goto(`${PAGE()}?idc=${slide.study}`);
  await expect(credit(page).getByRole("link", { name: /synthetic_collection/ })).toHaveAttribute("href", "https://portal.imaging.datacommons.cancer.gov/collections/synthetic_collection/", { timeout: 20000 });
});
