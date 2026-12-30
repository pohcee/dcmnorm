// Parametric maps on whole slides: each value where it belongs at every zoom, only what is in view is read, and the value under the pointer is the file's own.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openRow } = require("./list-helpers");
const { openFolder, writeSlideFiles } = require("./write-helpers");
const { load, pane, region, settle } = require("./segment-helpers");

let F, S, wasm, tmp, slide;
test.beforeAll(async () => {
  F = await import(path.join(__dirname, "../fixtures.mjs"));
  S = await load();
  wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-map-slide-"));
  slide = F.syntheticSlide(wasm, { ...S.SLIDE, tile: 256, levels: [1, 3, 11], objectiveLensPower: 20 });
});
test.afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const map = (more) => S.slideMap(wasm, { study: F.SLIDE_STUDY, slide, ...more });

const ready = async (page) => {
  await expect.poll(() => page.evaluate(() => {
    const all = DV.parametricMaps.all();
    const { slideViewport: s } = DV.viewportGrid.activeController;
    return s.isDrawn && all.length > 0 && all.every((r) => r.state === "failed" || !r.visible || (r.state === "ready" && DV.parametricMaps.styleOf(r) && !DV.parametricMaps.progressOf(r).left));
  }), { timeout: 30000 }).toBe(true);
  await settle(page);
};
async function openSlide(page, name, maps) {
  const dir = writeSlideFiles(tmp, name, [...slide, ...maps.map((bytes, i) => ({ name: `MAP/${i}`, bytes }))]);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid && DV.viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.isDrawn); }), { timeout: 30000 }).toBe(true);
  await ready(page);
}
const show = (page, view) => page.evaluate((v) => DV.viewportGrid.activeController.slideViewport.applySlideView(v), view).then(() => ready(page));

// Every point of the pane has the grey of the value that is there, but for those within two pixels of the map or the screen of where values end.
async function expectInPlace(page, { pixel, part = () => true, count = 500 }) {
  const { scale, points } = await page.evaluate(() => {
    DV.parametricMaps.setStyle(DV.parametricMaps.all()[0].id, { colormap: "grayscale", low: 0, high: 10.24, opacity: 1, below: true });
    const { slideViewport: s, $root } = DV.viewportGrid.activeController;
    s._draw();
    const canvas = $root.find(".viewer-seg-canvas")[0];
    const { width, height } = canvas;
    const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
    const f = width / s.area.clientWidth;
    const out = [];
    for (let y = 3; y < height; y += 7) for (let x = 3; x < width; x += 7) {
      const i = 4 * (y * width + x);
      out.push([...s.screenToBase([(x + 0.5) / f, (y + 0.5) / f]), data[i], data[i + 3]]);
    }
    return { scale: s.camera.scale * f, points: out };
  });
  const slack = Math.max(pixel, 1 / scale) * 2;
  const has = (x, y) => x >= 0 && y >= 0 && x < S.SLIDE.columns && y < S.SLIDE.rows && part(x, y) && !Number.isNaN(S.slideValueAt(x, y));
  const wrong = [];
  let seen = 0;
  for (const [x, y, grey, alpha] of points) {
    const is = has(x, y);
    if ([[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]].some(([dx, dy]) => has(x + dx * slack, y + dy * slack) !== is)) continue;
    const value = S.slideValueAt(x, y);
    // As far as the value changes within a pixel, and one step of the 256 greys.
    if (is ? alpha !== 255 || Math.abs(grey - (value / 10.24) * 256) > 2 + (Math.max(pixel, 1 / scale) * 3 * 25) / 1000 : alpha !== 0) wrong.push([Math.round(x), Math.round(y), value, grey, alpha]);
    if (is) seen += 1;
  }
  expect(wrong.slice(0, 5), `${wrong.length} of ${points.length} at ${scale}`).toEqual([]);
  expect(seen).toBeGreaterThan(count);
}

// What the pointer says at a point of the base level.
async function probe(page, x, y) {
  const at = await page.evaluate(([bx, by]) => {
    const { slideViewport: s } = DV.viewportGrid.activeController;
    const r = s.area.getBoundingClientRect();
    const [sx, sy] = s.baseToScreen([bx, by]);
    return { x: r.left + sx, y: r.top + sy };
  }, [x, y]);
  await page.mouse.move(at.x + 2, at.y);
  await page.mouse.move(at.x, at.y);
  await settle(page);
  return pane(page).locator(".viewport-probe-value").textContent();
}

for (const [name, given, pixel] of [
  ["a map of the base level", { columns: 4100, rows: 3070 }, 1],
  ["one of no level's size, with tiles of 100", { columns: 2050, rows: 1535, tile: 100 }, 2],
  ["a coarse one in a single frame", { columns: 82, rows: 61, isOne: true }, 50],
]) {
  test(`${name} lies in its place at every zoom, turned and flipped, and says its values`, async ({ page }) => {
    test.slow();
    await openSlide(page, name.replace(/\W+/g, "-"), [map(given)]);
    await expectInPlace(page, { pixel });
    await show(page, { centerX: 2100, centerY: 1400, scale: 0.6, rotation: 30, flipH: true });
    await expectInPlace(page, { pixel });
    // The file's own value, not the mean that is drawn.
    const said = /^(?:.* )?Attention ([\d.]+) no unit$/.exec(await probe(page, 2003, 1507));
    expect(Math.abs(Number(said[1]) - S.slideValueAt(2003, 1507))).toBeLessThan(0.002 + (pixel * 3) / 1000);
    await show(page, { centerX: 3000, centerY: 2200, scale: 3, rotation: 0, flipH: false });
    await expectInPlace(page, { pixel });
    // A region has the numbers of the map's pixels, however far the slide is zoomed out: here its values rise evenly, so their mean is that in the middle.
    await show(page, { centerX: 2050, centerY: 1535, scale: 0.15 });
    const [mean, spread] = (await region(page, "rect", [[1500, 1500], [2100, 1900]])).slice(-2);
    expect(Math.abs(Number(/^Attention: mean ([\d.]+) no unit, SD /.exec(mean)[1]) - S.slideValueAt(1800, 1700))).toBeLessThan(0.002 + (pixel * 1.5) / 1000);
    expect(Math.abs(Number(/Pixels (\d+)$/.exec(spread)[1]) / ((600 * 400) / pixel ** 2) - 1)).toBeLessThan(0.05);
    await show(page, { centerX: 500, centerY: 480, scale: 1 });
    expect(await probe(page, 300, 300)).toMatch(/Attention: no value$/);
  });
}

test("a part of the slide lies by its coordinates on the glass, and the other map of the file in its own unit", async ({ page }) => {
  await openSlide(page, "part", [map({ columns: 700, rows: 512, from: [1801, 1203], step: 2, slide: null, maps: 2 })]);
  const part = (x, y) => x >= 1801 && y >= 1203 && x < 1801 + 1400 && y < 1203 + 1024;
  await expectInPlace(page, { pixel: 2, part, count: 100 });
  await show(page, { centerX: 2400, centerY: 1700, scale: 1.3 });
  await expectInPlace(page, { pixel: 2, part });
  await page.getByRole("tab", { name: "Maps" }).click();
  await page.locator("[data-map-pick]").selectOption({ label: "Stiffness [kPa]" });
  await ready(page);
  expect(await probe(page, 2003, 1507)).toMatch(/Stiffness 15\.0\d* kPa$/);
  await expect(pane(page).locator(".viewer-map-bar .fusion-colorbar-unit")).toHaveText("kPa");
});

test("a small picture that names the slide's own matrix lies where its pixel spacing says, not stretched over the slide", async ({ page }) => {
  // As published ones are: 88 x 66 pixels of 45, which end 140 and 100 short of the slide's edges.
  const attributes = { "00480006": { vr: "UL", Value: [4100] }, "00480007": { vr: "UL", Value: [3070] } };
  await openSlide(page, "picture", [map({ columns: 88, rows: 66, isOne: true, from: [0, 0], step: 45, more: { attributes } })]);
  await expectInPlace(page, { pixel: 45, part: (x, y) => x < 3960 && y < 2970 });
  await show(page, { centerX: 3900, centerY: 2900, scale: 2 });
  await expectInPlace(page, { pixel: 45, part: (x, y) => x < 3960 && y < 2970, count: 100 });
});

test("zoomed in, only the tiles in view are read; its series in the list shows it on the slide", async ({ page }) => {
  await openSlide(page, "zoomed", [map({ columns: 4100, rows: 3070 })]);
  const read = await page.evaluate(async () => {
    const store = DV.parametricMaps;
    const [record] = store.all();
    // As if the slide had been opened at this place.
    for (const [key, one] of store.held) { store.held.delete(key); store.bytesHeld -= one.bytes; }
    DV.viewportGrid.activeController.slideViewport.applySlideView({ centerX: 1000, centerY: 1000, scale: 4 });
    await new Promise((r) => setTimeout(r, 1000));
    return { read: store.held.size, all: record.maps[0].frames.length };
  });
  expect(read.read).toBeGreaterThan(0);
  expect(read.read).toBeLessThan(read.all / 5);
  await expectInPlace(page, { pixel: 1 });
  await openRow(page, { kind: "parametric-map" });
  await expect(page.locator("#status-text")).toHaveText("Slide map is shown on its images");
  await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(1);
});
