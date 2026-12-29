const path = require("node:path");
const { test, expect } = require("./fixtures");

// The Imaging Data Commons' studies on the viewer's own page (app/idc, docs/viewer.md), over an archive of the test's (idc-archive.mjs) that answers in
// the place of the real services. The page is as `build-site.mjs --idc` makes it, so its policy is the published one's.
test.use({ serviceWorkers: "block" }); // the built site's would answer in the place of page.route
const PAGE = () => `${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`;
const panes = (page) => page.locator("#viewport-grid .viewport-pane");
const bar = (page) => page.locator(".page-idc-bar");
const status = (page) => bar(page).getByRole("status");
const module = (name) => import(path.join(__dirname, name));

async function withArchive(page, consoleErrors, { study, isOn = true, ...options } = {}) {
  const { API, DICOMWEB } = await module("../../app/idc/services.js");
  const { withIdc } = await module("../../scripts/build-site.mjs");
  const kit = await module("../idc-archive.mjs");
  const service = kit.archive(study, options);
  if (isOn) {
    await page.route((url) => url.origin + url.pathname === PAGE(), async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: withIdc(await response.text()) });
    });
  }
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  for (const origin of new Set([DICOMWEB, API].map((url) => new URL(url).origin))) {
    consoleErrors.allowOrigin(origin);
    await page.route(`${origin}/**`, async (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      const { status: code, type, body } = service.answer(route.request().url());
      return route.fulfill({ status: code, headers, contentType: type, body: body === null ? "" : typeof body === "string" ? body : Buffer.from(body) });
    });
  }
  return service;
}
const picture = (page) => expect(panes(page).first()).toHaveAttribute("data-picture", "full", { timeout: 20000 });
const shown = (page) => page.evaluate(() => [...document.querySelectorAll("#viewport-grid .viewport-pane")].map((pane) => pane.innerText.replace(/\s+/g, " ")));

test("a link opens a study, says where it is from, and loads all of it", async ({ page, consoleErrors }) => {
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const study = syntheticStudy(1);
  const service = await withArchive(page, consoleErrors, { study });
  await page.goto(`${PAGE()}?idc=${study.studyUid}`, { waitUntil: "load" });
  await picture(page);
  await expect(bar(page)).toContainText("Imaging Data Commons: synthetic_collection");
  await expect(bar(page)).toContainText("CC BY 4.0");
  await expect(bar(page).getByRole("link", { name: "10.5072/synthetic" })).toHaveAttribute("href", "https://doi.org/10.5072/synthetic");
  await expect(bar(page).getByRole("link", { name: "Open in IDC's viewer" })).toHaveAttribute("href", new RegExp(`StudyInstanceUIDs=${study.studyUid}$`));
  await expect(status(page)).toHaveText("");
  // Each object once.
  const objects = () => service.asked.filter((asked) => /\/instances\/[\d.]+$/.test(asked));
  await expect.poll(() => new Set(objects()).size, { timeout: 20000 }).toBe(study.objects.length);
  expect(objects()).toHaveLength(study.objects.length);
});

test("a series of the study is shown alone, one that it hasn't changes nothing", async ({ page, consoleErrors }) => {
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const study = syntheticStudy(1);
  await withArchive(page, consoleErrors, { study });
  await page.goto(`${PAGE()}?idc=${study.studyUid}&series=${study.single.series}`, { waitUntil: "load" });
  await expect.poll(() => shown(page), { timeout: 20000 }).toEqual([expect.stringContaining("SERIES 3")]);
  await picture(page);
  await page.goto(`${PAGE()}?idc=${study.studyUid}&series=1.2.3`, { waitUntil: "load" });
  await picture(page);
  await expect(page.getByText("This series is not in the study")).toHaveCount(0);
});

test("the start screen takes a link to a study, and says what is none", async ({ page, consoleErrors }) => {
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const { studyUid } = syntheticStudy(1);
  await withArchive(page, consoleErrors);
  await page.goto(`${PAGE()}?idc=hello`);
  const field = page.getByRole("textbox", { name: "Or open a public study of the Imaging Data Commons:" });
  await expect(field).toHaveValue("hello");
  await expect(page.getByRole("alert").filter({ hasText: "neither a StudyInstanceUID" })).toBeVisible();
  await field.fill(`https://viewer.imaging.datacommons.cancer.gov/v3/viewer/?StudyInstanceUIDs=${studyUid}`);
  await field.press("Enter");
  await expect(page).toHaveURL(`${PAGE()}?idc=${studyUid}`);
  await picture(page);
  await bar(page).getByRole("link", { name: "Open your own files" }).click();
  await expect(page).toHaveURL(PAGE());
  await expect(field).toHaveValue("");
});

test("a large segmentation waits for its button", async ({ page, consoleErrors }) => {
  const kit = await module("../idc-archive.mjs");
  const [ct, seg] = [kit.image(1, 1, 1), kit.asModality(kit.image(1, 2, 1), "SEG")];
  const service = await withArchive(page, consoleErrors, { study: { studyUid: ct.study, objects: [ct, seg] }, sizes: { [seg.series]: 93e6 } });
  await page.goto(`${PAGE()}?idc=${ct.study}`, { waitUntil: "load" });
  await picture(page);
  const isAsked = () => service.asked.some((asked) => asked.endsWith(`/instances/${seg.sop}`));
  expect(isAsked()).toBe(false);
  await bar(page).getByRole("button", { name: "Load SEG SERIES 2 (93 MB)" }).click();
  await expect(bar(page).getByRole("button", { name: /^Load/ })).toHaveCount(0);
  await expect.poll(isAsked).toBe(true);
});

test("a service that refuses is said so, and Try again goes on", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/status of 429/);
  const { syntheticStudy } = await module("../../src/testing/synthetic.js");
  const study = syntheticStudy(1);
  const service = await withArchive(page, consoleErrors, { study });
  service.fail(/\/instances\/[\d.]+$/, 429);
  await page.goto(`${PAGE()}?idc=${study.studyUid}`, { waitUntil: "load" });
  await expect(status(page)).toContainText("takes no more requests", { timeout: 20000 });
  service.fail(/\/instances\/[\d.]+$/, null);
  await page.getByRole("button", { name: /^Try again/ }).first().click();
  await picture(page);
  await expect(status(page)).toHaveText("");
});

test("a study that isn't there, and one of slides only", async ({ page, consoleErrors }) => {
  const kit = await module("../idc-archive.mjs");
  const slide = kit.asModality(kit.image(1, 1, 1), "SM");
  await withArchive(page, consoleErrors, { study: { studyUid: slide.study, objects: [slide] } });
  await page.goto(`${PAGE()}?idc=1.2.3.4&lang=es`, { waitUntil: "load" });
  await expect(page.locator("#viewer").getByText("Imaging Data Commons no tiene ese estudio")).toBeVisible({ timeout: 20000 });
  await expect(status(page)).toHaveText("");
  await page.goto(`${PAGE()}?idc=${slide.study}`, { waitUntil: "load" });
  await expect(page.locator("#viewer").getByText("This study has slides only")).toBeVisible({ timeout: 20000 });
  await expect(bar(page).getByRole("link", { name: "Open in IDC's viewer" })).toHaveAttribute("href", /\/slim\/studies\//);
});

test("a page that isn't built for it neither offers it nor asks for a study", async ({ page }) => {
  await page.goto(`${PAGE()}?idc=1.2.3.4`);
  await expect(page.locator("#local-start .page-samples")).toBeVisible();
  await expect(page.locator(".page-idc, .page-idc-bar")).toHaveCount(0);
});
