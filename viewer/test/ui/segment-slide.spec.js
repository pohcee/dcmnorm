// Segmentations on whole slides (src/viewer/segmentation-slide.js): they lie where they belong at every zoom, however the file is made, and only what is in view is read.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openRow } = require("./list-helpers");
const { openFolder, writeSlideFiles } = require("./write-helpers");
const { c, load, pane, showStored } = require("./segment-helpers");

let F, S, wasm, tmp, slide;
test.beforeAll(async () => {
  F = await import(path.join(__dirname, "../fixtures.mjs"));
  S = await load();
  wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-segment-slide-"));
  // The levels aren't exact fractions: 4100 / 3 and 3070 / 3 are rounded.
  slide = F.syntheticSlide(wasm, { ...S.SLIDE, tile: 256, levels: [1, 3, 11], objectiveLensPower: 20 });
});
test.afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const mask = (more) => S.slideMask(wasm, { study: F.SLIDE_STUDY, slide, ...more });

async function openSlide(page, name, masks) {
  const dir = writeSlideFiles(tmp, name, [...slide, ...masks.map((bytes, i) => ({ name: `MASK/${i}`, bytes }))]);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid && DV.viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.isDrawn); }), { timeout: 30000 }).toBe(true);
  await showStored(page);
  await ready(page);
}
const ready = (page) => expect.poll(() => page.evaluate(() => {
  const all = DV.segmentations.all();
  const { slideViewport: s } = DV.viewportGrid.activeController;
  return s.isDrawn && all.length > 0 && all.every((r) => r.state === "failed" || r.state === "unshown" || (r.state === "ready" && !DV.segmentations.progressOf(r).left));
}), { timeout: 30000 }).toBe(true);

// Points of the pane, each with the colour of the masks there (0: none, 1 to 3) and its place on the slide.
const look = (page) => page.evaluate(() => {
  DV.segmentations.setStyle({ mode: "fill", opacity: 1 });
  const { slideViewport: s, $root } = DV.viewportGrid.activeController;
  s._draw();
  const canvas = $root.find(".viewer-seg-canvas")[0];
  if (!canvas || canvas.style.display === "none") return { scale: s.camera.scale, points: [] };
  const { width, height } = canvas;
  const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
  const f = width / s.area.clientWidth;
  const points = [];
  for (let y = 3; y < height; y += 7) for (let x = 3; x < width; x += 7) {
    const i = 4 * (y * width + x);
    const at = s.screenToBase([(x + 0.5) / f, (y + 0.5) / f]);
    points.push([...at, data[i + 3] < 128 ? 0 : data[i] > 128 ? 1 : data[i + 2] > 128 ? 2 : 3]);
  }
  return { scale: s.camera.scale * f, points };
});

// Each point has the segment that is there, but for those within `slack` of an edge. -> how many of each there were
async function expectInPlace(page, { pixel, part = () => true }) {
  const { scale, points } = await look(page);
  const slack = Math.max(pixel, 1 / scale) * 1.5;
  const counts = [0, 0, 0, 0];
  const wrong = [];
  for (const [x, y, value] of points) {
    if (x < slack || y < slack || x > S.SLIDE.columns - slack || y > S.SLIDE.rows - slack) continue;
    const is = part(x, y) ? S.onSlideAt(x, y) : 0;
    const near = [[0, slack], [0, -slack], [slack, 0], [-slack, 0], [slack, slack], [-slack, slack], [slack, -slack], [-slack, -slack]];
    if (near.some(([dx, dy]) => (part(x + dx, y + dy) ? S.onSlideAt(x + dx, y + dy) : 0) !== is)) continue;
    counts[is] += 1;
    if (value !== is) wrong.push([Math.round(x), Math.round(y), is, value]);
  }
  expect(wrong.slice(0, 5), `${wrong.length} of ${points.length} at ${scale}`).toEqual([]);
  return counts;
}
const show = (page, view) => page.evaluate((view) => DV.viewportGrid.activeController.slideViewport.applySlideView(view), view).then(() => ready(page));

for (const [name, given, pixel] of [
  ["a binary one of the base level", () => [mask({ columns: 4100, rows: 3070 })], 1],
  ["a label map of a level between", () => [mask({ columns: 1367, rows: 1023, type: "labelmap" })], 3],
  ["one of no level's size, with tiles of 200", () => [mask({ columns: 2050, rows: 1535, tile: 200 })], 2],
]) {
  test(`${name} lies in its place at every zoom, turned and flipped`, async ({ page }) => {
    test.slow();
    await openSlide(page, name.replace(/\W+/g, "-"), given());
    const counts = await expectInPlace(page, { pixel });
    expect(counts[1]).toBeGreaterThan(500);
    await show(page, { centerX: 2900, centerY: 2200, scale: 0.6 });
    await expectInPlace(page, { pixel });
    await show(page, { centerX: 2100, centerY: 1400, scale: 2, rotation: 30, flipH: true });
    expect((await expectInPlace(page, { pixel }))[1]).toBeGreaterThan(500);
    await show(page, { centerX: 3000, centerY: 2200, scale: 6, rotation: 0, flipH: false });
    if (pixel < 3) expect((await expectInPlace(page, { pixel }))[2]).toBeGreaterThan(100);
  });
}

test("a part of the slide lies by its coordinates on the glass", async ({ page }) => {
  await openSlide(page, "part", [mask({ columns: 700, rows: 512, from: [1801, 1203], step: 2, slide: null })]);
  const part = (x, y) => x >= 1801 && y >= 1203 && x < 1801 + 1400 && y < 1203 + 1024;
  expect((await expectInPlace(page, { pixel: 2, part }))[1]).toBeGreaterThan(20);
  await show(page, { centerX: 1950, centerY: 1500, scale: 1.7 });
  expect((await expectInPlace(page, { pixel: 2, part }))[1]).toBeGreaterThan(500);
});

test("the files of a pyramid are one segmentation: the one that fits the zoom is read, and one hidden stays hidden in all", async ({ page }) => {
  await openSlide(page, "pyramid", [mask({ columns: 4100, rows: 3070 }), mask({ columns: 1367, rows: 1023, sop: `${F.SLIDE_STUDY}.77.2` }), mask({ columns: 373, rows: 279, sop: `${F.SLIDE_STUDY}.77.3` })]);
  const read = () => page.evaluate(() => DV.segmentations.all().map((r) => r.slide.levels.map((l) => [l.model.grid.planes[0].columns, l.reader.read > 0])));
  await expect.poll(async () => (await read()).length).toBe(1);
  await ready(page);
  const first = (await read())[0];
  expect(first.map(([n]) => n)).toEqual([4100, 1367, 373]);
  expect(first[0][1]).toBe(false); // the slide fitted needs none of the largest
  await expectInPlace(page, { pixel: 11 });
  await show(page, { centerX: 3000, centerY: 2200, scale: 1.5 });
  expect((await read())[0][0][1]).toBe(true);
  await expectInPlace(page, { pixel: 1 });
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect(page.locator("#segments-list .seg-group")).toHaveCount(1);
  await page.getByRole("button", { name: "Hide Nuclei" }).click();
  expect((await look(page)).points.every(([, , v]) => v !== 2)).toBe(true);
  await show(page, { centerX: 2050, centerY: 1535, scale: 0.3 });
  expect((await look(page)).points.every(([, , v]) => v !== 2)).toBe(true);
});

test("only what is in view is read; the Segments tab has the areas, and a click on a name shows the segment", async ({ page }) => {
  await openSlide(page, "view", [mask({ columns: 4100, rows: 3070 })]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect.poll(() => page.evaluate(() => DV.segmentations.isWhole(DV.segmentations.all()[0]))).toBe(true);
  const list = page.locator("#segments-list");
  // pi * 700² pixels of 0.0005 mm
  const [{ segments }] = await page.evaluate(() => DV.segmentations.list());
  expect(segments[0].areaMm2).toBeCloseTo(Math.PI * 700 ** 2 * 0.0005 ** 2, 3);
  await list.locator(".seg-name", { hasText: "Speck" }).click();
  await ready(page);
  const at = await c(page, (c) => c.slideViewport.camera);
  expect(Math.abs(at.centerX - 3902)).toBeLessThan(260);
  expect(Math.abs(at.centerY - 202)).toBeLessThan(260);
  expect((await look(page)).points.filter(([, , v]) => v === 3).length).toBeGreaterThan(0);
  // Its own series in the list shows it on the slide too.
  await page.getByRole("tab", { name: "Series" }).click();
  await openRow(page, { kind: "segmentation" });
  await expect(page.locator("#status-text")).toHaveText("Slide mask is shown on its images");
});

test("zoomed in, only the tiles in view are read", async ({ page }) => {
  await openSlide(page, "zoomed", [mask({ columns: 4100, rows: 3070 })]);
  const got = await page.evaluate(async () => {
    const store = DV.segmentations;
    const [record] = store.all();
    // As if the slide had been opened at this place.
    const [{ reader, model }] = record.slide.levels;
    for (const layer of model.layers) for (const [plane, tiles] of [...layer.planes]) for (const i of [...tiles.keys()]) model.putTile(layer, plane, i, null);
    reader.forget(() => true);
    model.touch();
    DV.viewportGrid.activeController.slideViewport.applySlideView({ centerX: 1000, centerY: 1000, scale: 4 });
    await new Promise((r) => setTimeout(r, 1500));
    return { read: reader.read, all: reader.frames.length };
  });
  expect(got.read).toBeGreaterThan(0);
  expect(got.read).toBeLessThan(got.all / 3);
  await expectInPlace(page, { pixel: 1 });
});

test("a level of a pyramid that is turned on before a larger one is read stays on in the one that they become", async ({ page }) => {
  const small = `${F.SLIDE_STUDY}.77.2`;
  const dir = writeSlideFiles(tmp, "late", [...slide, ...[mask({ columns: 4100, rows: 3070 }), mask({ columns: 1367, rows: 1023, sop: small })].map((bytes, i) => ({ name: `MASK/${i}`, bytes }))]);
  await page.addInitScript(() => { globalThis.__go = new Promise((resolve) => { globalThis.__release = resolve; }); });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await page.evaluate((small) => {
    const { describe } = DV.SegmentationStore.prototype;
    DV.SegmentationStore.prototype.describe = function (record) { return record.sop === small || record.isOwn ? describe.call(this, record) : globalThis.__go.then(() => describe.call(this, record)); };
  }, small);
  await openFolder(page, dir);
  await expect.poll(() => page.evaluate((small) => { const r = DV.segmentations && DV.segmentations.record(small); return !!r && r.state; }, small), { timeout: 30000 }).toBe("ready");
  await page.evaluate((small) => { DV.segmentations.setVisible({ segmentation: small }, true); globalThis.__release(); }, small);
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().map((r) => [r.sop, r.visible, r.slide && r.slide.levels.length]))).toEqual([[expect.not.stringContaining(small), true, 2]]);
  // Each of the two files is that one, for the menu once.
  expect(await page.evaluate(() => {
    const { objects } = DV.viewerExtensions;
    return [objects.list().map(({ shown }) => shown), DV.studyObjects.onPane(DV.viewportGrid.activeController).length];
  })).toEqual([[true, true], 1]);
  expect(await page.evaluate(async (small) => [await DV.viewerExtensions.objects.setShown(small, false), DV.segmentations.all()[0].visible], small)).toEqual([true, false]);
});
