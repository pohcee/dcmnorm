const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { settle } = require("./segment-helpers");

// The made-up studies of the viewer's own page (app/samples, docs/viewer.md "The samples"), also in the published site
// (DV_UITEST_SITE): what a visitor sees at once, and that drawing and saving work on them.
const PAGE = () => `${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`;
const panes = (page) => page.locator("#viewport-grid .viewport-pane");
const bar = (page) => page.locator(".page-sample-bar");
const names = (page) => page.evaluate(() => DV.segmentations.all().flatMap((r) => (r.model ? r.model.segments : []).map((s) => s.name)));

async function open(page, id, query = "") {
  await page.addInitScript(() => localStorage.setItem("dv-identity-name", "Ana"));
  await page.goto(`${PAGE()}?sample=${id}${query}`, { waitUntil: "load" });
  if (id !== "slide") await expect(panes(page).first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 40000 });
  // It says so until the images and the segments are there: a few seconds, and more without a graphics card.
  await expect(bar(page).getByRole("status")).not.toContainText(/being made|Création/, { timeout: 60000 });
  await page.waitForFunction(() => window.DV && DV.segmentations, null, { timeout: 30000 });
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().length + DV.parametricMaps.all().length), { timeout: 30000 }).toBeGreaterThan(0);
}
// A computer with a graphics card, by what it says: the one that runs this may have none, and gets the slice alone then.
const withCard = (page) => page.addInitScript(() => {
  const { getParameter } = WebGL2RenderingContext.prototype;
  WebGL2RenderingContext.prototype.getParameter = function (name) {
    return name === 0x9246 ? "ANGLE (NVIDIA GeForce RTX 3060)" : getParameter.call(this, name); // UNMASKED_RENDERER_WEBGL
  };
});
const withoutCard = (page) => page.addInitScript(() => {
  const { getParameter } = WebGL2RenderingContext.prototype;
  WebGL2RenderingContext.prototype.getParameter = function (name) {
    return name === 0x9246 ? "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)" : getParameter.call(this, name);
  };
});
// How many of a pane's pixels have clearly another color than grey.
async function colored(page, n) {
  const png = await panes(page).nth(n).locator(".viewport-area").screenshot();
  return page.evaluate(async (data) => {
    const picture = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
    const context = new OffscreenCanvas(picture.width, picture.height).getContext("2d");
    context.drawImage(picture, 0, 0);
    const { data: px } = context.getImageData(0, 0, picture.width, picture.height);
    let found = 0;
    for (let i = 0; i < px.length; i += 4) if (Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) > 40) found += 1;
    return found;
  }, png.toString("base64"));
}
async function save(page, testInfo, name) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#dv-btn-save").click()]);
  const file = testInfo.outputPath(name);
  await download.saveAs(file);
  const wasm = await (await import(path.join(__dirname, "../fixtures.mjs"))).loadWasm();
  return { wasm, bytes: new Uint8Array(fs.readFileSync(file)) };
}

test("the start screen offers the samples, and a link opens one", async ({ page }) => {
  await page.goto(PAGE());
  const offer = page.locator("#local-start .page-samples");
  await expect(offer.getByRole("link")).toHaveText(["Body CT with organs", "Perfusion maps", "Radiotherapy contours", "Tissue slide"]);
  await offer.getByRole("link", { name: "Radiotherapy contours" }).click();
  await expect(bar(page)).toContainText("Nobody was scanned", { timeout: 40000 });
  await expect(panes(page).first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
});

test("the CT shows its organs on a slice, in two planes and in 3D; what is painted is saved to a file", async ({ page }, testInfo) => {
  test.setTimeout(240000); // planes and 3D without a graphics card
  await withCard(page);
  await open(page, "organs");
  await expect(panes(page)).toHaveCount(4);
  await expect(bar(page).getByRole("listitem")).toHaveCount(3);
  await expect.poll(() => names(page), { timeout: 30000 }).toEqual(["Liver", "Spleen", "Kidneys", "Lungs", "Heart", "Mass"]);
  for (const n of [0, 1, 2, 3]) await expect.poll(() => colored(page, n), { timeout: 60000, message: `pane ${n}` }).toBeGreaterThan(2000);

  await page.locator("#btn-tool-segment").click();
  const box = await panes(page).first().locator(".viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2 - 20, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  await settle(page);
  const { wasm, bytes } = await save(page, testInfo, "drawn.dcm");
  const saved = wasm.readSegmentation(bytes);
  expect(saved.describe().segments).toHaveLength(1);
});

test("the plan shows its contours, and a copy of them is saved as a structure set", async ({ page }, testInfo) => {
  test.setTimeout(90000);
  await withoutCard(page);
  await open(page, "plan");
  await expect(panes(page)).toHaveCount(1); // planes and 3D would take such a computer a minute
  await expect.poll(() => names(page), { timeout: 30000 }).toEqual(["GTV", "CTV", "PTV", "Heart", "Lung L", "Esophagus", "Spinal cord"]);
  await expect.poll(() => colored(page, 0), { timeout: 30000 }).toBeGreaterThan(300);
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.locator(".seg-name", { hasText: "GTV" }).click();
  await page.getByRole("button", { name: "Edit a copy" }).click();
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().some((r) => r.isOwn))).toBe(true);
  const { wasm, bytes } = await save(page, testInfo, "plan.dcm");
  expect(wasm.readStructureSet(bytes).description.rois.map((roi) => roi.label)).toContain("GTV");
});

test("the perfusion maps show in color with their scale, and the pointer reads a value", async ({ page }) => {
  test.setTimeout(90000);
  await withoutCard(page);
  await open(page, "flow");
  await expect.poll(() => colored(page, 0), { timeout: 30000 }).toBeGreaterThan(5000);
  await expect(panes(page).first().locator(".viewer-map-bar .fusion-colorbar-unit")).toHaveText("mL/min/(100 g)");
  await expect(bar(page).getByRole("listitem")).toHaveCount(3);
  const box = await panes(page).first().locator(".viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
  await expect(panes(page).first().locator(".viewport-probe-value")).toHaveText(/Blood flow (8|9|10)\d(\.\d+)? mL\/min\/\(100 g\)$/);
});

test("the slide shows its areas and nuclei", async ({ page }) => {
  test.setTimeout(90000);
  await open(page, "slide");
  await expect.poll(async () => (await names(page)).sort(), { timeout: 30000 }).toEqual(["Nuclei", "Stroma", "Tumor"]);
  const shapes = () => page.evaluate(() => DV.segmentations.all().flatMap((r) => (r.model && r.model.groups ? [...r.model.groups.values()].map((g) => [...g.ids()].length) : [])));
  await expect.poll(async () => Math.max(0, ...(await shapes()))).toBeGreaterThan(1000);
  // The tumor's fill, which the picture itself has not.
  await expect.poll(() => colored(page, 0), { timeout: 30000 }).toBeGreaterThan(50000);
});

test("the bar speaks the page's language, can be closed, and leads back to the reader's own files", async ({ page }) => {
  test.setTimeout(90000);
  await withoutCard(page);
  await open(page, "organs", "&lang=fr");
  await expect(bar(page)).toContainText("Personne n'a été examiné");
  const height = () => page.locator("#viewer").evaluate((el) => el.getBoundingClientRect().height);
  const before = await height();
  await bar(page).getByRole("button", { name: "Fermer cette barre" }).click();
  await expect(bar(page)).toHaveCount(0);
  expect(await height()).toBeGreaterThan(before);
  await page.locator("#local-btn-open").click();
  await expect(page.locator("#local-start .page-samples")).toBeVisible({ timeout: 20000 });
  expect(new URL(page.url()).search).toBe("?lang=fr");
});
