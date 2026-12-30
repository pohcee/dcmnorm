// Painting segments on whole slides at one level of them (src/viewer/segmentation-edit.js "on a slide"), and saving them as tiled files.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles, openFolder, writeSlideFiles } = require("./write-helpers");
const { c, load, pane, saveAs, settle, showStored } = require("./segment-helpers");

let F, S, T, wasm, tmp, slide;
test.beforeAll(async () => {
  F = await import(path.join(__dirname, "../fixtures.mjs"));
  T = await import(path.join(__dirname, "../slide-tiff.mjs"));
  S = await load();
  wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-segment-slide-draw-"));
  // Pixels of 0.5, 1.5 and 5.5 micrometers: 20x, 6.7x and 1.8x.
  slide = F.syntheticSlide(wasm, { ...S.SLIDE, tile: 256, levels: [1, 3, 11], objectiveLensPower: 20 });
});
test.afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
test.beforeEach(({ page }) => page.addInitScript(() => localStorage.setItem("dv-identity-name", "Ana")));

const LEVEL = { columns: 1367, rows: 1023 };
const mask = (more) => S.slideMask(wasm, { study: F.SLIDE_STUDY, slide, ...more });
const isDrawn = (page) => expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid && DV.viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.isDrawn); }), { timeout: 30000 }).toBe(true);

async function openSlide(page, name, more = []) {
  const dir = writeSlideFiles(tmp, name, [...slide, ...more.map((bytes, i) => ({ name: `MASK/${i}`, bytes }))]);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await isDrawn(page);
  await showStored(page);
  return dir;
}
const show = async (page, view) => {
  await page.evaluate((view) => DV.viewportGrid.activeController.slideViewport.applySlideView(view), view);
  await isDrawn(page);
  await settle(page);
};
// Where points of the pane are on the slide.
const onSlide = (page, points) => page.evaluate((points) => {
  const { slideViewport: s } = DV.viewportGrid.activeController;
  const { left, top } = s.area.getBoundingClientRect();
  return points.map(([x, y]) => s.screenToBase([x - left, y - top]));
}, points);

// A drag through points of the pane, in its px from the middle. -> where on the slide it went
async function drag(page, points, options = {}) {
  const box = await pane(page).locator(".viewport-area").boundingBox();
  const at = points.map(([x, y]) => [Math.round(box.x + box.width / 2 + x), Math.round(box.y + box.height / 2 + y)]);
  if (options.shift) await page.keyboard.down("Shift");
  await page.mouse.move(...at[0]);
  await page.mouse.down();
  for (const p of at.slice(1)) await page.mouse.move(...p);
  await page.mouse.up();
  if (options.shift) await page.keyboard.up("Shift");
  await settle(page);
  return onSlide(page, at);
}

// Every segment: {name: {level, has: ["x,y" in pixels of its level]}} of those that `only` (a function of the record) lets through.
const masks = (page) => page.evaluate(async () => {
  const api = DV.viewerExtensions.segmentations;
  const out = [];
  for (const one of api.list()) {
    for (const s of one.segments) {
      const { size: [, w], planes } = await api.mask({ segmentation: one.id, segment: s.uid });
      out.push({ title: one.title, name: s.name, level: one.level, has: planes.flatMap((p) => [...p.data].flatMap((v, i) => (v ? [`${p.tile.column + (i % w)},${p.tile.row + Math.floor(i / w)}`] : []))).sort() });
    }
  }
  return out;
});

const far = ([x, y], line) => Math.min(...line.map((p, i) => {
  const q = line[Math.min(i + 1, line.length - 1)];
  const [dx, dy] = [q[0] - p[0], q[1] - p[1]];
  const k = dx || dy ? Math.max(0, Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(x - p[0] - k * dx, y - p[1] - k * dy);
}));
// The pixels of `has` are those whose middle is within `radius` of the line, on the base level; those on the edge may be either.
function expectPainted(has, line, radius, { columns, rows } = LEVEL) {
  const [sx, sy] = [S.SLIDE.columns / columns, S.SLIDE.rows / rows];
  const there = new Set(has);
  const reach = radius + 2 * sx;
  const [x0, x1] = [Math.min(...line.map((p) => p[0])) - reach, Math.max(...line.map((p) => p[0])) + reach].map((v) => Math.floor(v / sx));
  const [y0, y1] = [Math.min(...line.map((p) => p[1])) - reach, Math.max(...line.map((p) => p[1])) + reach].map((v) => Math.floor(v / sy));
  const wrong = [];
  let inside = 0;
  for (let y = Math.max(0, y0); y <= y1; y++) for (let x = Math.max(0, x0); x <= x1; x++) {
    const away = far([(x + 0.5) * sx, (y + 0.5) * sy], line) - radius;
    const is = there.delete(`${x},${y}`);
    if (away < 0) inside += 1;
    if (Math.abs(away) > 0.1 * sx && is !== away < 0) wrong.push([x, y, is, away]);
  }
  expect(wrong.slice(0, 5), `${wrong.length} wrong`).toEqual([]);
  expect([...there].slice(0, 5), "nothing elsewhere").toEqual([]);
  expect(inside).toBeGreaterThan(3);
}
const radius = (page) => c(page, (c) => c.segmentTool.radius(c.segmentTool._context([0, 0])));
const unsaved = (page) => page.evaluate(() => DVStudySave.state().dirty.segmentations);
const panel = (page) => page.locator("#segment-tool-panel");

// The slide with what was saved, in a browser that has no draft of it.
async function fresh(page, name, files, given = slide) {
  const context = await page.context().browser().newContext();
  const other = await context.newPage();
  const dir = writeSlideFiles(tmp, name, [...given, ...files.map((file, i) => ({ name: `SAVED/${i}`, bytes: fs.readFileSync(file) }))]);
  await other.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(other, dir);
  await isDrawn(other);
  const there = await masks(other);
  await context.close();
  return there;
}

for (const encoding of ["binary", "labelmap", "fractional"]) {
  test(`a stroke is where the pointer was, turned and flipped too, and is saved and read back as it was: ${encoding}`, async ({ page }, testInfo) => {
    test.slow();
    await openSlide(page, `stroke-${encoding}`);
    await show(page, { centerX: 1700, centerY: 1300, scale: 0.4, rotation: 30, flipH: true });
    await page.keyboard.press("b");
    const line = await drag(page, [[-150, -60], [90, -20], [120, 100]]);
    const [first] = await masks(page);
    expect(first.level).toEqual({ totalRows: 1023, totalColumns: 1367 });
    const r = await radius(page);
    expectPainted(first.has, line, r);
    expect((await page.evaluate(() => DV.viewerExtensions.segmentations.list()))[0].on.sop).toBe(slide[1].sop);
    if (encoding !== "binary") {
      await page.getByRole("tab", { name: "Segments" }).click();
      await page.getByLabel("Saved as").selectOption(encoding);
      await drag(page, [[0, 150], [30, 170]]);
    }
    const drawn = (await masks(page)).map(({ name, has }) => ({ name, has }));
    const file = await saveAs(page, testInfo, "saved.dcm");
    const d = wasm.readSegmentation(fs.readFileSync(file)).describe();
    expect([d.type, d.layout, d.totalPixelMatrix.columns, d.totalPixelMatrix.rows]).toEqual([encoding, "slide", 1367, 1023]);
    expect(d.numberOfFrames).toBeLessThan(12); // of 24 tiles
    expect((await fresh(page, `fresh-${encoding}`, [file])).map(({ name, has }) => ({ name, has }))).toEqual(drawn);
  });
}

test("zoomed in the brush is finer, the eraser takes away, outlines are filled, and each is one step back", async ({ page }) => {
  await openSlide(page, "tools");
  await show(page, { centerX: 2000, centerY: 1500, scale: 0.4 });
  await page.keyboard.press("b");
  const coarse = await radius(page);
  await show(page, { centerX: 2000, centerY: 1500, scale: 4 });
  const fine = await radius(page);
  expect(fine).toBeCloseTo(coarse / 10, 3);
  const line = await drag(page, [[-60, 0], [60, 0]]);
  const [one] = await masks(page);
  expectPainted(one.has, line, fine);
  // Shift turns the brush around.
  const cut = await drag(page, [[0, -80], [0, 80]], { shift: true });
  const [less] = await masks(page);
  expect(less.has.length).toBeLessThan(one.has.length);
  const left = one.has.filter((p) => !less.has.includes(p));
  for (const p of left) {
    const [x, y] = p.split(",").map(Number);
    expect(far([((x + 0.5) * 4100) / 1367, ((y + 0.5) * 3070) / 1023], cut)).toBeLessThan(fine + 3);
  }
  await page.keyboard.press("Control+z");
  expect((await masks(page))[0].has).toEqual(one.has);

  await show(page, { centerX: 2000, centerY: 1500, scale: 0.3 });
  await page.locator("#btn-tool-segment-toggle").click();
  await panel(page).getByRole("button", { name: "Polygon fill" }).click();
  const box = await pane(page).locator(".viewport-area").boundingBox();
  const corners = [[-200, -100], [150, -120], [100, 140]].map(([x, y]) => [Math.round(box.x + box.width / 2 + x), Math.round(box.y + box.height / 2 + y)]);
  for (const p of corners) await page.mouse.click(...p);
  await page.keyboard.press("Enter");
  await settle(page);
  const at = await onSlide(page, corners);
  const [filled] = await masks(page);
  const area = Math.abs(at.reduce((n, [x, y], i) => n + x * at[(i + 1) % 3][1] - at[(i + 1) % 3][0] * y, 0) / 2) / ((4100 / 1367) * (3070 / 1023));
  expect(Math.abs(filled.has.length / area - 1)).toBeLessThan(0.01);
  await panel(page).getByRole("button", { name: "Undo" }).click();
  expect((await masks(page))[0].has).toEqual(one.has);
  // The wheel stays the slide's.
  const before = await c(page, (c) => c.slideViewport.camera.scale);
  await page.mouse.move(...corners[0]);
  await page.mouse.wheel(0, -200);
  await expect.poll(() => c(page, (c) => c.slideViewport.camera.scale)).toBeGreaterThan(before);
});

test("what is painted at another magnification is another segmentation, and the panel has only what a slide can use", async ({ page }) => {
  await openSlide(page, "levels");
  await show(page, { centerX: 2000, centerY: 1500, scale: 1 });
  await page.keyboard.press("b");
  await page.locator("#btn-tool-segment-toggle").click();
  const level = panel(page).getByLabel("Paints at");
  await expect(level.locator("option")).toHaveText(["20×", "6.7×", "1.8×"]);
  await expect(level.locator("option:checked")).toHaveText("6.7×");
  for (const name of ["Grow region", "Copy to next image", "Fill between slices"]) await expect(panel(page).getByRole("button", { name })).toHaveCount(0);
  await expect(panel(page).getByText("Only values in a range")).toHaveCount(0);
  await expect(panel(page).getByText("Only on this image")).toHaveCount(0);
  const size = panel(page).locator('[data-segment-set="size"] + .seg-value');
  const mm = 2 * (await radius(page)) * 0.0005;
  await expect(size).toHaveText(`${(mm * 1000).toFixed(0)} µm`);
  await drag(page, [[-100, 0], [0, 0]]);
  await level.selectOption({ label: "20×" });
  await expect(panel(page).getByText("The first stroke makes a segment")).toBeVisible();
  const line = await drag(page, [[50, 40], [90, 60]]);
  const all = await masks(page);
  expect(all.map((m) => m.level.totalColumns)).toEqual([1367, 4100]);
  expectPainted(all[1].has, line, await radius(page), S.SLIDE);
  // Back to the first one with its level.
  await level.selectOption({ label: "6.7×" });
  await drag(page, [[0, 100], [20, 100]]);
  const now = await masks(page);
  expect(now).toHaveLength(2);
  expect(now[0].has.length).toBeGreaterThan(all[0].has.length);
  expect(now[1].has).toEqual(all[1].has);
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.locator(".seg-group").nth(1).locator(".seg-name").click();
  await page.locator("#btn-tool-segment-toggle").click(); // the click outside closed it
  await expect(level.locator("option:checked")).toHaveText("20×");
});

test("unsaved segments are there again after the page was loaded again", async ({ page }) => {
  const dir = await openSlide(page, "draft");
  await page.keyboard.press("b");
  await drag(page, [[-150, 0], [100, 20]]);
  const before = await masks(page);
  await page.evaluate(() => DVStudySave.drafted());
  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
  await openFolder(page, dir);
  await isDrawn(page);
  await expect.poll(() => masks(page)).toEqual(before);
  expect(await unsaved(page)).toBe(1);
  await page.keyboard.press("b");
  await drag(page, [[-100, 80], [100, 80]]);
  const [after] = await masks(page);
  expect(after.has.length).toBeGreaterThan(before[0].has.length);
  const canvas = pane(page).locator(".viewer-seg-canvas");
  await expect(canvas).toBeVisible();
});

for (const [name, given] of [["of a level's size", { columns: 1367, rows: 1023 }], ["of a size of its own", { columns: 2050, rows: 1535, tile: 200 }]]) {
  test(`a copy of another's segmentation can be corrected and saved: ${name}`, async ({ page }, testInfo) => {
    test.slow();
    await openSlide(page, `copy-${given.columns}`, [mask(given)]);
    await page.getByRole("tab", { name: "Segments" }).click();
    const original = await masks(page);
    await page.getByRole("button", { name: "Edit a copy" }).click();
    await expect.poll(() => page.evaluate(() => DV.segmentations.all().filter((r) => r.isOwn).length)).toBe(1);
    const both = await masks(page);
    expect(both.slice(3).map((m) => m.has)).toEqual(original.map((m) => m.has));
    await show(page, { centerX: 3000, centerY: 2200, scale: 1 });
    await page.locator(".seg-group").nth(1).locator(".seg-name", { hasText: "Nuclei" }).click();
    await page.keyboard.press("b");
    const line = await drag(page, [[-100, 0], [100, 30]]);
    const now = (await masks(page)).slice(3);
    const size = { columns: given.columns, rows: given.rows };
    const added = now[1].has.filter((p) => !original[1].has.includes(p));
    expect(added.length).toBeGreaterThan(20);
    const r = await radius(page);
    for (const p of added) {
      const [x, y] = p.split(",").map(Number);
      expect(far([((x + 0.5) * 4100) / size.columns, ((y + 0.5) * 3070) / size.rows], line)).toBeLessThan(r + 0.5 * (4100 / size.columns));
    }
    expect(now[0].has).toEqual(original[0].has);
    const file = await saveAs(page, testInfo, "saved.dcm");
    const again = await fresh(page, `copy-fresh-${given.columns}`, [file]);
    expect(again.map(({ name, has }) => ({ name, has }))).toEqual(now.map(({ name, has }) => ({ name, has })));
  });
}

test("a copy of an empty mask can be painted on; where it has no pixels a stroke or an outline says so", async ({ page }, testInfo) => {
  test.slow();
  // 410 x 307 pixels, a tenth of the slide's, but each of only 5 of them: by its coordinates it is on the upper left quarter.
  await openSlide(page, "empty", [mask({ columns: 410, rows: 307, from: [0, 0], step: 5, isEmpty: true })]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect(page.locator(".seg-group").first()).toContainText("By its coordinates it covers only a part of the slide");
  await page.getByRole("button", { name: "Edit a copy" }).click();
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().filter((r) => r.isOwn).length)).toBe(1);
  const says = expect(page.locator("#status-text"));
  const painted = async () => (await masks(page)).flatMap((m) => m.has);

  await show(page, { centerX: 3000, centerY: 2300, scale: 0.5 });
  await page.keyboard.press("b");
  await drag(page, [[-60, 0], [60, 20]]);
  await says.toContainText("covers only a part of this image: nothing can be drawn here");
  expect(await painted()).toEqual([]);

  await show(page, { centerX: 1000, centerY: 800, scale: 0.5 });
  const line = await drag(page, [[-60, 0], [60, 20]]);
  await says.not.toContainText("nothing can be drawn here");
  const now = await masks(page);
  const { has } = now.find((m) => m.has.length);
  const r = await radius(page);
  expect(has.length).toBeGreaterThan(20);
  for (const p of has) {
    const [x, y] = p.split(",").map(Number);
    expect(far([(x + 0.5) * 5, (y + 0.5) * 5], line)).toBeLessThan(r + 2.5);
  }
  const file = await saveAs(page, testInfo, "saved.dcm");
  expect((await fresh(page, "empty-fresh", [file])).flatMap((m) => m.has)).toEqual(has);

  // An outline says so too.
  await show(page, { centerX: 3000, centerY: 2300, scale: 0.5 });
  await page.locator("#btn-tool-segment-toggle").click();
  await panel(page).getByRole("button", { name: "Freehand fill" }).click();
  await drag(page, [[-60, -40], [60, -40], [60, 40], [-60, 40], [-60, -40]]);
  await says.toContainText("nothing can be drawn here");
  expect(await painted()).toEqual(has);
});

test("on a slide that is no DICOM file segments are drawn, saved and found again, and the tab says what they belong to", async ({ page }, testInfo) => {
  const file = testInfo.outputPath("slide.svs");
  fs.writeFileSync(file, T.syntheticSvs({ width: 2048, height: 1536, tile: 256, jpeg: wasm }));
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [file]);
  await isDrawn(page);
  await page.keyboard.press("b");
  await drag(page, [[-100, 0], [60, 40]]);
  const drawn = await masks(page);
  expect(drawn[0].has.length).toBeGreaterThan(20);
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect(page.locator(".seg-group")).toContainText("The slide is no DICOM file");
  const saved = await saveAs(page, testInfo, "saved.dcm");
  const context = await page.context().browser().newContext();
  const other = await context.newPage();
  await other.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(other, [file, saved]);
  await isDrawn(other);
  expect((await masks(other)).map((m) => m.has)).toEqual(drawn.map((m) => m.has));
  await context.close();
});

test("from code: a mask in tiles or of a whole level is laid on the level that is named, and wrong ones change nothing", async ({ page }) => {
  await openSlide(page, "code");
  const got = await page.evaluate(async (sop) => {
    const api = DV.viewerExtensions.segmentations;
    const series = DV.viewportGrid.activeController.selectedSeries.seriesInstanceUID;
    const id = await api.create({ on: { series }, level: { totalRows: 1023, totalColumns: 1367 } });
    const label = { id: "t", name: "Tumor", color: "#ff0000" };
    const source = { kind: "automatic", name: "Net", version: "1" };
    const on = { sop };
    // Half as large as the 40 x 60 pixels of the level that it is of.
    const segment = await api.add(id, { label, source }, { size: [20, 30], sourceSize: [40, 60], planes: [{ on, tile: { row: 250, column: 500 }, encoding: "bytes", data: new Uint8Array(600).fill(1) }] });
    const sizeOf = async (of = segment) => (await api.mask({ segmentation: id, segment: of })).planes.map((p) => [p.tile.row, p.tile.column, p.data.reduce((n, v) => n + v, 0)]);
    const tiles = await sizeOf();
    await api.update({ segmentation: id, segment }, { mode: "add", mask: { size: [1023, 1367], planes: [{ on, encoding: "polygons", polygons: [[[0, 0], [10, 0], [10, 10], [0, 10]]] }] } });
    const more = await sizeOf();
    const { size, planes } = await api.mask({ segmentation: id, segment }, { encoding: "rle" });
    const twin = await api.add(id, { label, source }, { size, planes });
    const same = JSON.stringify((await api.mask({ segmentation: id, segment: twin }, { encoding: "rle" })).planes) === JSON.stringify(planes);
    const left = await sizeOf(); // the twin took it all
    const refused = [];
    const tryIt = (fn) => fn().then(() => refused.push("none"), (e) => refused.push(e.code));
    await tryIt(() => api.create({ on: { series }, level: { totalRows: 5, totalColumns: 5 } }));
    await tryIt(() => api.update({ segmentation: id, segment }, { mask: { size: [4, 4], planes: [{ on, encoding: "bytes", data: new Uint8Array(16) }] } }));
    await tryIt(() => api.update({ segmentation: id, segment }, { mask: { size: [4, 4], planes: [{ on, tile: { row: -1, column: 0 }, encoding: "bytes", data: new Uint8Array(16) }] } }));
    await tryIt(() => api.update({ segmentation: id, segment }, { mask: { size: [4, 4], planes: [{ on: { sop: "1.2.3" }, tile: { row: 0, column: 0 }, encoding: "bytes", data: new Uint8Array(16) }] } }));
    return { tiles, more, same, left, refused, last: await sizeOf(twin), list: api.list()[0].level };
  }, slide[1].sop);
  expect(got).toEqual({
    tiles: [[0, 256, 12 * 6], [0, 512, 48 * 6], [256, 256, 12 * 34], [256, 512, 48 * 34]],
    more: [[0, 0, 100], [0, 256, 72], [0, 512, 288], [256, 256, 408], [256, 512, 1632]], same: true, left: [],
    last: [[0, 0, 100], [0, 256, 72], [0, 512, 288], [256, 256, 408], [256, 512, 1632]],
    refused: ["DV_SEG_GRID", "DV_SEG_GRID", "DV_SEG_GRID", "DV_SEG_GRID"], list: { totalRows: 1023, totalColumns: 1367 },
  });
});
