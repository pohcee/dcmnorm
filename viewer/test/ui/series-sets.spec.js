// A series of several b-values is listed as its sets (src/core/viewer-core/series-sets.js, docs/viewer.md "Sets of one series").
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");
const { hostPage, expectImage } = require("./host-page");

const B = [0, 500, 1000];
const kit = () => import(path.join(__dirname, "../time-fixtures.mjs"));
const b = (t) => ({ "00189087": { vr: "FD", bytes: new Uint8Array(Float64Array.of(B[t]).buffer) } });
const inPane = (page, fn, arg) => page.evaluate(`(${fn})(DV.viewportGrid.controllers[0], ${JSON.stringify(arg)})`);
const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();
const says = (page, text) => expect(pane(page).locator(".hud-subtitle")).toContainText(text);
const items = (page) => page.locator(".thumb-item");
const drawn = async (page, files) => {
  const key = await inPane(page, (c) => c._drawnKey);
  const file = files.find(({ sop }) => key && key.split(":")[0] === sop);
  return file && { t: file.t, k: file.k };
};

async function open(page, testInfo, options = {}) {
  const { timeScan } = await kit();
  const files = timeScan({ points: 3, modality: "MR", tags: b, description: "DWI", ...options });
  const paths = files.map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, paths);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  return files;
}
const show = (page, n) => inPane(page, async (_c, i) => {
  await DV.viewportGrid.activateSeriesInPane(0, DV.getStudyUid(), i);
}, n);

for (const order of ["time", "slice"]) {
  test(`each b-value is an entry of the list, held together with the others, and scrolls through its own slices: ${order}`, async ({ page }, testInfo) => {
    const files = await open(page, testInfo, { order });
    await expect(items(page)).toHaveCount(3);
    await expect(items(page).locator(".thumb-title")).toContainText(["b 0", "b 500", "b 1000"]);
    await expect(items(page).locator(".thumb-set-badge")).toHaveText(["1/3", "2/3", "3/3"]);
    await expect(items(page).nth(1)).toHaveClass(/thumb-set\b/);
    expect(await items(page).nth(1).evaluate((el) => parseFloat(getComputedStyle(el, "::before").width))).toBeGreaterThan(1);
    await show(page, 1);
    await says(page, "Image 1/6");
    await pane(page).locator(".viewport-area").hover();
    await page.mouse.wheel(0, 100);
    await says(page, `Image 2/6 (no. ${files.findIndex(({ t, k }) => t === 1 && k === 1) + 1})`);
    await expect.poll(() => drawn(page, files)).toEqual({ t: 1, k: 1 });
  });
}

test("the MPR of each set is made of its own images", async ({ page }, testInfo) => {
  await open(page, testInfo);
  const { CURVE } = await kit();
  for (const set of [2, 0, 1]) {
    await show(page, set);
    await inPane(page, (c) => c.setMprView("axial"));
    await page.waitForFunction(() => { const m = DV.viewportGrid.controllers[0].mprController; return m.active && !m.buildingVolume && m.gpuMode; });
    const [depth, value] = await inPane(page, (c) => {
      const r = c.mprController.gpuRenderer;
      const m = r.volumeMeta;
      return [m.depth, r.readVolumeFloats(3, 11, 11, 1, 1)[0] * m.rescaleSlope + m.effectiveIntercept];
    });
    expect(depth).toBe(6);
    expect(value, `set ${set}`).toBeCloseTo(CURVE[set], 0);
    await inPane(page, (c) => c.exitMpr());
  }
});

test("the reader has the sets as one series and apart again, and the pane stays at its image", async ({ page }, testInfo) => {
  const files = await open(page, testInfo);
  await show(page, 2);
  await inPane(page, (c) => c.setMprView("axial"));
  await page.waitForFunction(() => DV.viewportGrid.controllers[0].mprController.active);
  await inPane(page, (c) => c.exitMpr());
  await page.keyboard.press("ArrowDown");
  await says(page, "Image 2/6");
  const before = await drawn(page, files);
  expect(before).toEqual({ t: 2, k: 1 });
  const choose = async (name) => {
    await pane(page).locator(".hud-subtitle").click();
    await page.getByRole("menuitem", { name }).click();
  };
  await choose("Show as one series");
  await expect(items(page)).toHaveCount(1);
  await expect(items(page).locator(".thumb-set-badge")).toHaveCount(0);
  await says(page, "Image 14/18");
  await expect.poll(() => drawn(page, files)).toEqual(before);
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => drawn(page, files)).toEqual({ t: 2, k: 2 });
  await choose("Show as 3 sets");
  await expect(items(page)).toHaveCount(3);
  await says(page, "Image 3/6");
  await expect.poll(() => drawn(page, files)).toEqual({ t: 2, k: 2 });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0].seriesIndex)).toBe(2);
});

test("two sets side by side scroll together at the same slice", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await page.evaluate(async () => {
    DV.viewportGrid.setLayout("1x2");
    DV.viewportGrid.setLinkEnabled(true);
    await DV.viewportGrid.activateSeriesInPane(0, DV.getStudyUid(), 0);
    await DV.viewportGrid.activateSeriesInPane(1, DV.getStudyUid(), 2);
    DV.viewportGrid.setActiveIndex(0);
  });
  const places = () => page.evaluate(() => DV.viewportGrid.controllers.slice(0, 2).map((c) => [c.seriesIndex, c.selectedSeriesImageIndex]));
  await expect.poll(places).toEqual([[0, 0], [2, 0]]);
  await pane(page).locator(".viewport-area").hover();
  await page.mouse.wheel(0, 100);
  await page.mouse.wheel(0, 100);
  await expect.poll(places).toEqual([[0, 2], [2, 2]]);
});

test("a host is told which set is meant, and opens it again; with the tool hidden the series is whole", async ({ page }) => {
  const { timeScan, TIME_STUDY } = await kit();
  const files = timeScan({ points: 3, modality: "MR", tags: b, description: "DWI" });
  await hostPage(page, { files: { C: files.map(({ name, bytes }) => ({ path: name, base64: Buffer.from(bytes).toString("base64") })) } });
  const mount = (options = {}) => page.evaluate(async ([studyUid, more]) => {
    window.__told = [];
    window.__badges = [];
    const activate = ({ session }) => {
      window.__x = session;
      session.badges.add({ target: "series", text: (ref) => (window.__badges.push(ref), ref.set ? `S${ref.set.index}` : null) });
    };
    await window.__host.open({ patient: "C", studyUid, extensions: [{ id: "host.x", activate }], ...more });
    window.__host.session.on("view-changed", (said) => window.__told.push(said && said.set ? said.set.index : null));
  }, [TIME_STUDY, options]);
  await mount();
  await expectImage(page);
  await expect(page.locator("#viewer .thumb-item .dv-ext-badges")).toHaveText(["S1", "S2", "S3"]);
  const first = (t) => files.find((f) => f.t === t && f.k === 0).sop;
  const state = () => page.evaluate(() => window.__x.view.state());
  expect((await state()).set).toEqual({ index: 1, count: 3, label: "b 0", sop: first(0) });
  const { study, series } = await state();
  expect(await page.evaluate((ref) => window.__x.view.open(ref), { study, series, sop: first(2) })).toBe(true);
  await expect.poll(async () => (await state()).set).toEqual({ index: 3, count: 3, label: "b 1000", sop: first(2) });
  // Planes of two sets are places of their own, though neither names an image.
  await inPane(page, (c) => c.setMprView("axial"));
  await expect.poll(async () => (await state()).sop).toBe(null);
  const { view: kept, ...plane } = await state();
  expect(plane.set.index).toBe(3);
  await show(page, 1);
  await expect.poll(async () => (await state()).set.index).toBe(2);
  await expect.poll(() => page.evaluate(() => window.__told.at(-1))).toBe(2);
  expect(await page.evaluate((ref) => window.__x.view.open(ref), { study, series, set: plane.set })).toBe(true);
  await expect.poll(async () => (await state()).set.index).toBe(3);
  await show(page, 0);
  expect(await page.evaluate((view) => window.__x.view.open({ view }), kept)).toBe(true);
  await expect.poll(async () => { const at = await state(); return [at.sop, at.set.index]; }).toEqual([null, 3]);
  await page.evaluate(() => window.__host.session.close());
  await mount({ config: { tools: { hide: ["sets"] } } });
  await expectImage(page);
  await expect(page.locator("#viewer .thumb-item")).toHaveCount(1);
  expect((await state()).set).toBeUndefined();
});
