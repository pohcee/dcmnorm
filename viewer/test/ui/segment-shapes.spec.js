// Slide annotations in the viewer (src/viewer/segmentation-shapes*.js): shapes of a file lie where they belong, others are drawn, changed, removed and saved.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles, openFolder, writeSlideFiles } = require("./write-helpers");
const { c, load, open, pane, saveAs, settle, showStored } = require("./segment-helpers");

let F, S, T, wasm, tmp, slide;
test.beforeAll(async () => {
  F = await import(path.join(__dirname, "../fixtures.mjs"));
  T = await import(path.join(__dirname, "../slide-tiff.mjs"));
  S = await load();
  wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-segment-shapes-"));
  slide = F.syntheticSlide(wasm, { ...S.SLIDE, tile: 256, levels: [1, 3, 11], objectiveLensPower: 20 });
});
test.afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
test.beforeEach(({ page }) => page.addInitScript(() => localStorage.setItem("dv-identity-name", "Ana")));

const cells = (more) => S.slideAnnotations(wasm, { study: F.SLIDE_STUDY, slide, ...more });
const isDrawn = (page) => expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid && DV.viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.isDrawn); }), { timeout: 30000 }).toBe(true);
async function openSlide(page, name, more = []) {
  const dir = writeSlideFiles(tmp, name, [...slide, ...more.map((bytes, i) => ({ name: `ANN/${i}`, bytes }))]);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await isDrawn(page);
  if (more.length) await expect.poll(() => page.evaluate(() => DV.segmentations.all().length > 0 && DV.segmentations.all().every((r) => r.state === "ready"))).toBe(true);
  await showStored(page);
  await settle(page);
  return dir;
}
const show = async (page, view) => {
  await page.evaluate((view) => DV.viewportGrid.activeController.slideViewport.applySlideView(view), view);
  await isDrawn(page);
  await settle(page);
};
const TURNED = { centerX: 1700, centerY: 1300, scale: 0.4, rotation: 30, flipH: true };

// Every group: {id, name, shape, all: [[x, y, ...]] in points of the base level, rounded to a tenth}.
const shapes = (page) => page.evaluate(() => {
  const slide = DV.segmentationSlideOf(DV.viewportGrid.activeController);
  const M = DVSegmentationModel;
  return DV.segmentations.all().filter((r) => r.model && r.model.isShapes).flatMap((r) => {
    const back = M.invert(DV.segmentations.placeOnSlide(r, slide).matrix);
    return r.model.segments.map((s) => {
      const group = r.model.groups.get(s.slot);
      const all = group ? [...group.ids()].map((id) => {
        const p = group.points(id);
        return Array.from({ length: p.length / 2 }, (_, i) => M.apply(back, [p[2 * i], p[2 * i + 1]]).map((v) => Math.round(v * 10) / 10));
      }) : [];
      return { own: r.isOwn, name: s.name, shape: s.shape, all };
    });
  });
});
const tidy = (list) => list.map(({ name, shape, all }) => ({ name, shape, all }));

// The colours that the segments' canvas has at points of the base level: [r, g, b] or null.
const colours = (page, points) => page.evaluate((points) => {
  DV.segmentations.setStyle({ mode: "both", opacity: 1 });
  const { slideViewport: s, $root } = DV.viewportGrid.activeController;
  s._draw();
  const canvas = $root.find(".viewer-seg-canvas")[0];
  const f = canvas.width / s.area.clientWidth;
  return points.map((p) => {
    const [x, y] = s.baseToScreen(p).map((v) => Math.floor(v * f));
    const d = canvas.style.display === "none" ? [0, 0, 0, 0] : canvas.getContext("2d").getImageData(x, y, 1, 1).data;
    return d[3] < 128 ? null : [d[0], d[1], d[2]].map((v) => (v > 128 ? 255 : 0)).join();
  });
}, points);
const [RED, GREEN, BLUE, CYAN, PINK] = ["255,0,0", "0,255,0", "0,0,255", "0,255,255", "255,0,255"];

// Points of the pane, in its px from the middle, as places on the page and on the slide.
async function places(page, points) {
  const box = await pane(page).locator(".viewport-area").boundingBox();
  const at = points.map(([x, y]) => [Math.round(box.x + box.width / 2 + x), Math.round(box.y + box.height / 2 + y)]);
  const on = await page.evaluate((points) => {
    const { slideViewport: s } = DV.viewportGrid.activeController;
    const { left, top } = s.area.getBoundingClientRect();
    return points.map(([x, y]) => s.screenToBase([x - left, y - top]));
  }, at);
  return { at, on };
}
async function drag(page, points) {
  const { at, on } = await places(page, points);
  await page.mouse.move(...at[0]);
  await page.mouse.down();
  for (const p of at.slice(1)) await page.mouse.move(...p, { steps: 4 });
  await page.mouse.up();
  await settle(page);
  return on;
}
async function click(page, points, options = {}) {
  const { at, on } = await places(page, points);
  if (options.shift) await page.keyboard.down("Shift");
  for (const p of at) await page.mouse.click(...p);
  if (options.shift) await page.keyboard.up("Shift");
  await settle(page);
  return on;
}
// Where a point of the base level is, in the pane's px from the middle.
const onScreen = (page, points) => page.evaluate((points) => {
  const { slideViewport: s } = DV.viewportGrid.activeController;
  return points.map((p) => s.baseToScreen(p)).map(([x, y]) => [x - s.area.clientWidth / 2, y - s.area.clientHeight / 2]);
}, points);

const panel = (page) => page.locator("#segment-tool-panel");
async function draws(page, kind) {
  if (!(await panel(page).isVisible())) await page.locator("#btn-tool-segment-toggle").click();
  if (await panel(page).getByRole("button", { name: "Shapes", exact: true }).getAttribute("aria-pressed") !== "true") await panel(page).getByRole("button", { name: "Shapes", exact: true }).click();
  await panel(page).getByRole("button", { name: kind, exact: true }).click();
  await page.locator("#btn-tool-segment-toggle").click();
}
const near = (a, b, by = 0.2) => {
  expect(a.length).toBe(b.length);
  a.forEach((p, i) => p.forEach((v, k) => expect(Math.abs(v - b[i][k])).toBeLessThanOrEqual(by)));
};
// In any order: the writer turns a polygon and begins a rectangle where it likes.
const isAmong = (all, p, by = 0.2) => expect(Math.min(...all.map((q) => Math.hypot(q[0] - p[0], q[1] - p[1])))).toBeLessThanOrEqual(by);
const sameShape = (a, b) => {
  expect(a.length).toBe(b.length);
  for (const p of a) isAmong(b, p);
};

async function fresh(page, name, files) {
  const context = await page.context().browser().newContext();
  const other = await context.newPage();
  const dir = writeSlideFiles(tmp, name, [...slide, ...files.map((file, i) => ({ name: `SAVED/${i}`, bytes: Buffer.isBuffer(file) ? file : fs.readFileSync(file) }))]);
  await other.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(other, dir);
  await isDrawn(other);
  await expect.poll(() => other.evaluate(() => DV.segmentations.all().every((r) => r.state === "ready"))).toBe(true);
  const there = await shapes(other);
  await context.close();
  return there;
}

for (const [name, more] of [
  ["in pixels of the base level", () => ({})],
  ["in pixels of a smaller level", () => ({ level: { columns: 1367, rows: 1023, sop: slide[1].sop } })],
  ["in mm on the glass", () => ({ inMm: true })],
]) {
  test(`annotations ${name} lie on what they are of at every zoom, turned and flipped`, async ({ page }) => {
    const { bytes, dots } = cells(more());
    await openSlide(page, name.replace(/\W+/g, "-"), [bytes]);
    const [a, b] = [dots[0], dots[200]];
    const points = [a, b, [a[0] + 25, a[1] + 25], [400, 300], [500, 420], [500, 2050], [1500, 1100], [1700, 1250], [1700, 950], [3300, 500], [2900, 500]];
    const is = [BLUE, BLUE, null, RED, RED, GREEN, PINK, PINK, null, CYAN, null];
    await show(page, { centerX: 2050, centerY: 1535, scale: 0.8 });
    const shown = async (list) => page.evaluate((list) => {
      const { slideViewport: s } = DV.viewportGrid.activeController;
      return list.map((p) => s.baseToScreen(p)).map(([x, y]) => x > 5 && y > 5 && x < s.area.clientWidth - 5 && y < s.area.clientHeight - 5);
    }, list);
    let seen = 0;
    for (const view of [{ centerX: 2050, centerY: 1535, scale: 0.23 }, { centerX: 2800, centerY: 1700, scale: 0.6 }, { centerX: 900, centerY: 900, scale: 0.9, rotation: 40, flipH: true }, { centerX: 2650, centerY: 1850, scale: 5, rotation: 0, flipH: false }]) {
      await show(page, view);
      const there = await shown(points);
      const found = await colours(page, points);
      points.forEach((p, i) => {
        if (!there[i] || (view.scale < 0.5 && i === 2)) return;
        seen += 1;
        expect(found[i], `${p} at ${view.scale}`).toBe(is[i]);
      });
    }
    expect(seen).toBeGreaterThan(14);
  });
}

test("the tab has the groups with their numbers and measurements, hides one, and goes to one; the pointer on a shape says what it is", async ({ page }) => {
  const { bytes, dots } = cells();
  await openSlide(page, "tab", [bytes]);
  await page.getByRole("tab", { name: "Segments" }).click();
  const list = page.locator("#segments-list");
  await expect(list.locator(".seg-row")).toHaveCount(5);
  const row = (name) => list.locator(".seg-row", { hasText: name });
  await expect(row("Nuclei")).toContainText(`${dots.length} shapes`);
  await expect(row("Nuclei")).toContainText("Polygon · Nucleus · Stars");
  await expect(row("Fields")).toContainText("1 shape");
  await row("Nuclei").locator(".seg-name").click();
  await expect(row("Nuclei")).toContainText(`Area: 90 to ${89 + dots.length}, mean`);
  await isDrawn(page);
  const camera = await c(page, (c) => c.slideViewport.camera);
  expect(Math.abs(camera.centerX - 3100)).toBeLessThan(5);
  expect(Math.abs(camera.centerY - 2200)).toBeLessThan(5);
  // What is under the pointer, with any tool.
  await show(page, { centerX: 2700, centerY: 1850, scale: 2 });
  const tip = pane(page).locator(".viewer-shape-tip");
  const over = async (p) => {
    const [at] = await onScreen(page, [p]);
    await page.mouse.move(...(await places(page, [at])).at[0]);
  };
  await over(dots[0]);
  await expect(tip).toHaveText(/^NucleiArea 90 µm²$/);
  await over(dots[1]);
  await expect(tip).toHaveText("Nuclei"); // the file has no area of that one
  await over([dots[0][0] + 25, dots[0][1] + 25]);
  await expect(tip).toBeHidden();
  await page.getByRole("button", { name: "Hide Nuclei" }).click();
  expect(await colours(page, [dots[0]])).toEqual([null]);
  const [{ on, level, segments }] = await page.evaluate(() => DV.segmentations.list());
  expect([on.sop, level]).toEqual([slide[0].sop, undefined]);
  expect(segments.map((s) => [s.shape, s.shapes])).toEqual([["POLYGON", dots.length], ["POINT", 2], ["POLYLINE", 1], ["ELLIPSE", 1], ["RECTANGLE", 1]]);
});

test("each kind of shape is drawn where the pointer was, on a slide that is turned and flipped, and is saved and read back as it was", async ({ page }, testInfo) => {
  test.slow();
  await openSlide(page, "draw");
  await show(page, TURNED);
  await draws(page, "Rectangle");
  const [r0, r1] = await drag(page, [[-250, 40], [-150, 100]]);
  await draws(page, "Ellipse");
  const [e0, e1] = await drag(page, [[-100, 40], [20, 100]]);
  await draws(page, "Point");
  const dots = await click(page, [[60, 60], [80, 90]]);
  await draws(page, "Line");
  const line = await click(page, [[120, 50], [160, 90], [220, 60]]);
  await page.keyboard.press("Enter");
  await draws(page, "Polygon");
  const { at, on: corners } = await places(page, [[-60, 130], [60, 140], [10, 200]]);
  await page.mouse.click(...at[0]);
  await page.mouse.click(...at[1]);
  await page.mouse.dblclick(...at[2]);
  await settle(page);
  const free = await drag(page, [[150, 130], [220, 130], [220, 200], [150, 200], [152, 135]]);
  const drawn = await shapes(page);
  expect(drawn.map((s) => [s.shape, s.all.length])).toEqual([["RECTANGLE", 1], ["ELLIPSE", 1], ["POINT", 2], ["POLYLINE", 1], ["POLYGON", 2]]);
  const [rectangle, ellipse, points, lines, polygons] = drawn.map((s) => s.all);
  isAmong(rectangle[0], r0);
  isAmong(rectangle[0], r1);
  // The box on the screen that was dragged across is around the ellipse.
  const [a, b] = await onScreen(page, [e0, e1]);
  const ends = await onScreen(page, ellipse[0]);
  near(ends, [[a[0], (a[1] + b[1]) / 2], [b[0], (a[1] + b[1]) / 2], [(a[0] + b[0]) / 2, a[1]], [(a[0] + b[0]) / 2, b[1]]], 0.5);
  near(points.map((p) => p[0]), dots);
  near(lines[0], line);
  near(polygons[0], corners);
  expect(polygons[1].length).toBeGreaterThan(8);
  isAmong(polygons[1], free[0]);
  expect(await page.evaluate(() => DVStudySave.state().dirty.segmentations)).toBe(1);
  await page.keyboard.press("Control+z");
  expect((await shapes(page))[4].all).toHaveLength(1);
  await page.keyboard.press("Control+Shift+z");
  expect(await shapes(page)).toEqual(drawn);

  const file = await saveAs(page, testInfo, "saved.dcm");
  const { description: d } = wasm.readAnnotations(fs.readFileSync(file));
  expect([d.dimensions, d.pixelOrigin, d.references[0].sopInstanceUid, d.contentCreator]).toEqual([2, "VOLUME", slide[0].sop, "Ana"]);
  const again = await fresh(page, "draw-fresh", [file]);
  expect(again.map((s) => [s.name, s.shape, s.own])).toEqual(drawn.map((s) => [s.name, s.shape, false]));
  again.forEach((s, i) => s.all.forEach((shape, k) => sameShape(shape, drawn[i].all[k])));
});

test("a shape is picked, moved, stretched and removed, and what it was is a step back", async ({ page }) => {
  await openSlide(page, "change");
  await show(page, { centerX: 2000, centerY: 1500, scale: 0.5 });
  await draws(page, "Rectangle");
  await drag(page, [[-100, 20], [0, 80]]);
  await draws(page, "Polygon");
  await click(page, [[50, 20], [150, 20], [100, 100]]);
  await page.keyboard.press("Enter");
  const before = await shapes(page);
  await draws(page, "Change a shape");
  await click(page, [[-50, 50]]); // inside the rectangle
  await expect(pane(page).locator(".viewer-seg-tool .seg-tool-first")).toHaveCount(4);
  const [, to] = await drag(page, [[0, 80], [40, 120]]);
  const [[from]] = before.map((s) => s.all[0]);
  near((await shapes(page))[0].all[0], [from, [to[0], from[1]], to, [from[0], to[1]]], 0.3);
  // All of it: by a press inside.
  const [p, q] = await drag(page, [[100, 40], [130, 70]]);
  near((await shapes(page))[1].all[0], before[1].all[0].map(([x, y]) => [x + q[0] - p[0], y + q[1] - p[1]]), 0.3);
  await page.keyboard.press("Delete");
  expect((await shapes(page))[1].all).toEqual([]);
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  expect(tidy(await shapes(page))).toEqual(tidy(before));
  // Shift and a click removes one with any of the kinds; a locked one stays.
  await draws(page, "Point");
  await click(page, [[-50, 50]], { shift: true });
  expect((await shapes(page)).map((s) => s.all.length)).toEqual([0, 1]);
  await page.evaluate(() => {
    const [r] = DV.segmentations.all();
    DV.segmentationEditor.setProperties({ segmentation: r.id, segment: r.model.segments[1].uid }, { locked: true });
  });
  await click(page, [[100, 40]], { shift: true });
  expect((await shapes(page)).map((s) => s.all.length)).toEqual([0, 1]);
});

test("a copy of another's annotations is changed and saved, with the measurements of those that stayed; the original stays", async ({ page }, testInfo) => {
  test.slow();
  const { bytes, dots } = cells({ inMm: true });
  await openSlide(page, "copy", [bytes]);
  await page.getByRole("tab", { name: "Segments" }).click();
  const original = await shapes(page);
  await show(page, { centerX: 2700, centerY: 1850, scale: 2 });
  await draws(page, "Change a shape");
  const [first, third] = await onScreen(page, [dots[0], dots[2]]);
  await click(page, [first]);
  await expect(page.locator("#status-text")).toHaveText(/can't be changed\. Edit a copy/);
  await page.getByRole("button", { name: "Edit a copy" }).click();
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().filter((r) => r.isOwn).length)).toBe(1);
  const copied = (await shapes(page)).slice(5);
  copied.forEach((s, i) => s.all.forEach((shape, k) => (k % 40 === 0 ? sameShape(shape, original[i].all[k]) : null)));
  await click(page, [first], { shift: true });
  await draws(page, "Polygon");
  await page.locator(".seg-group").nth(1).locator(".seg-name", { hasText: "Nuclei" }).click();
  await click(page, [[third[0] + 40, third[1] + 40], [third[0] + 70, third[1] + 40], [third[0] + 55, third[1] + 65]]);
  await page.keyboard.press("Enter");
  const file = await saveAs(page, testInfo, "saved.dcm");
  const { description: d } = wasm.readAnnotations(fs.readFileSync(file));
  const [nuclei] = d.groups;
  expect([nuclei.shapes, nuclei.algorithmType, nuclei.algorithmName]).toEqual([dots.length, "SEMIAUTOMATIC", "Stars"]);
  expect(nuclei.measurements).toHaveLength(1);
  const { values, shapes: of } = nuclei.measurements[0];
  const all = new Array(nuclei.shapes).fill(null);
  values.forEach((v, i) => (all[of ? of[i] : i] = v));
  expect([all[0], all[1], all[dots.length - 2], all[dots.length - 1]]).toEqual([null, 92, 89 + dots.length, null]);
  const again = await fresh(page, "copy-fresh", [Buffer.from(bytes), file]);
  expect(again).toHaveLength(10);
  expect(again.slice(0, 5).map((s) => s.all.length)).toEqual(original.map((s) => s.all.length));
});

test("the reader's own are taken up again after they were saved, and the next save takes the place of the last; all removed, nothing is left", async ({ page }, testInfo) => {
  test.slow();
  await openSlide(page, "own");
  await draws(page, "Point");
  await click(page, [[0, 60]]);
  const one = await saveAs(page, testInfo, "one.dcm");
  await click(page, [[50, 60]]);
  const two = await saveAs(page, testInfo, "two.dcm");
  const both = await fresh(page, "own-both", [one, two]);
  expect(both.map((s) => s.all.length)).toEqual([2]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.getByRole("button", { name: "Delete all" }).click();
  const gone = await saveAs(page, testInfo, "gone.dcm");
  expect(await fresh(page, "own-gone", [one, two, gone])).toEqual([]);
});

test("shapes that aren't saved are there again after the page was loaded again", async ({ page }) => {
  const dir = await openSlide(page, "draft");
  await draws(page, "Rectangle");
  await drag(page, [[-100, 20], [0, 80]]);
  const before = await shapes(page);
  await page.evaluate(() => DVStudySave.drafted());
  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
  await openFolder(page, dir);
  await isDrawn(page);
  await expect.poll(() => shapes(page)).toEqual(before);
  await draws(page, "Rectangle");
  await drag(page, [[50, 20], [100, 80]]);
  expect((await shapes(page)).map((s) => s.all.length)).toEqual([2]);
});

test("masks and shapes are apart: a brush makes no shape, the list's choice brings the tool that fits, and only a slide has shapes", async ({ page }) => {
  await openSlide(page, "apart");
  await draws(page, "Rectangle");
  await drag(page, [[-100, 20], [0, 80]]);
  await page.keyboard.press("b");
  await drag(page, [[50, 40], [120, 60]]);
  const kinds = await page.evaluate(() => DV.segmentations.all().map((r) => [!!r.model.isShapes, r.model.segments.length]));
  expect(kinds).toEqual([[true, 1], [false, 1]]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.locator(".seg-group").first().locator(".seg-name").click();
  expect(await c(page, (c) => c.viewerToolMode)).toBe("segment-shape");
  await page.locator(".seg-group").nth(1).locator(".seg-name").click();
  expect(await c(page, (c) => c.viewerToolMode)).toBe("segment-brush");
  await page.locator(".seg-group").first().getByRole("button", { name: "Delete all" }).click();
  expect(await shapes(page)).toEqual([]);
  const refused = await page.evaluate(async () => {
    const api = DV.viewerExtensions.segmentations;
    const [{ id, segments }] = api.list();
    return (await api.mask({ segmentation: id, segment: segments[0].uid })).planes.length;
  });
  expect(refused).toBeGreaterThan(0);
});

test("a CT has no shapes", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  await page.keyboard.press("b");
  await page.locator("#btn-tool-segment-toggle").click();
  await expect(panel(page).getByRole("button", { name: "Brush" })).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Shapes" })).toHaveCount(0);
});

test("annotations from code belong to the reader's session, and those of no slide here are refused", async ({ page }) => {
  const { bytes, dots } = cells();
  await openSlide(page, "code");
  const give = (data) => page.evaluate(async (data) => {
    const api = DV.viewerExtensions.segmentations;
    const bytes = Uint8Array.from(atob(data), (x) => x.charCodeAt(0)).buffer;
    const id = await api.importObject(bytes).catch((e) => e.code);
    const one = api.list().find((s) => s.id === id);
    const mask = one && await api.mask({ segmentation: id, segment: one.segments[0].uid }).catch((e) => e.code);
    return { id, shapes: one && one.segments.map((s) => s.shapes), readOnly: one && one.readOnly, mask };
  }, Buffer.from(data).toString("base64"));
  const got = await give(bytes);
  expect(got.shapes).toEqual([dots.length, 2, 1, 1, 1]);
  expect([got.readOnly, got.mask]).toEqual([true, "DV_SEG_ENCODING"]);
  await show(page, { centerX: 2050, centerY: 1535, scale: 0.3 });
  expect(await colours(page, [[3300, 500]])).toEqual([CYAN]);
  expect((await give(cells({ level: { columns: 4100, rows: 3070, sop: "1.2.3.4" }, sop: "1.2.3.5" }).bytes)).id).toBe("DV_SEG_GRID");
});

test("on a slide that is no DICOM file shapes are drawn, saved and found again", async ({ page }, testInfo) => {
  const file = testInfo.outputPath("slide.svs");
  fs.writeFileSync(file, T.syntheticSvs({ width: 2048, height: 1536, tile: 256, jpeg: wasm }));
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [file]);
  await isDrawn(page);
  await draws(page, "Ellipse");
  await drag(page, [[-100, 20], [0, 80]]);
  const drawn = await shapes(page);
  const saved = await saveAs(page, testInfo, "saved.dcm");
  const context = await page.context().browser().newContext();
  const other = await context.newPage();
  await other.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(other, [file, saved]);
  await isDrawn(other);
  await expect.poll(() => shapes(other)).toHaveLength(1);
  sameShape((await shapes(other))[0].all[0], drawn[0].all[0]);
  await context.close();
});

for (const what of ["replaced", "removed", "closed"]) {
  test(`annotations that are ${what} are off the slide in the event, and so is what is said of one`, async ({ page }) => {
    await openSlide(page, `gone-${what}`, [cells().bytes]);
    await show(page, { centerX: 2750, centerY: 1850, scale: 1.4 });
    const tip = page.locator(".viewer-shape-tip");
    const { x, y } = await pane(page).locator(".viewport-area").boundingBox();
    const at = await page.evaluate(() => {
      const { slideViewport } = DV.viewportGrid.activeController;
      const [r] = DV.segmentations.all();
      const back = DVSegmentationModel.invert(DV.segmentations.placeOnSlide(r, DV.segmentationSlideOf(DV.viewportGrid.activeController)).matrix);
      for (const s of r.model.segments) for (const id of r.model.groups.get(s.slot).ids()) {
        const p = r.model.groups.get(s.slot).points(id);
        const q = slideViewport.baseToScreen(DVSegmentationModel.apply(back, [p[0], p[1]]));
        if (q[0] > 60 && q[1] > 60 && q[0] < slideViewport.area.clientWidth - 60 && q[1] < slideViewport.area.clientHeight - 60) return q;
      }
      return null;
    });
    await page.mouse.move(x + at[0], y + at[1]);
    await expect(tip).toBeVisible();
    const seen = () => page.evaluate(() => {
      const canvas = document.querySelector(".viewer-seg-canvas");
      const tip = document.querySelector(".viewer-shape-tip");
      return { drawn: !!canvas && canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.some((v) => v), said: tip ? tip.textContent : "" };
    });
    expect(await seen()).toEqual({ drawn: true, said: expect.stringMatching(/./) });
    // Looked at in the event itself, before anything else runs.
    const then = await page.evaluate(([what, seen]) => {
      const grid = DV.viewportGrid;
      const [record] = DV.segmentations.all();
      const entry = grid.activeController.studyEntry;
      const change = { studyUid: entry.studyInstanceUID, sops: new Set([record.sop]), grid, studyStore: DV.studyStore, entry, metadata: true };
      if (what === "replaced") DV.studyViews.list().find((v) => v.name === "the segmentations").replaced(change);
      else if (what === "removed") {
        for (const series of entry.seriesList) series.instances = (series.instances || []).filter((i) => i.sopInstanceUID !== record.sop);
        DV.segmentations.refresh(entry.studyInstanceUID);
      } else grid.controllers.forEach((c) => c.segmentationLayer.destroy());
      return new Function(`return (${seen})()`)();
    }, [what, String(() => {
      const canvas = document.querySelector(".viewer-seg-canvas");
      const tip = document.querySelector(".viewer-shape-tip");
      return { drawn: !!canvas && canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.some((v) => v), said: tip ? tip.textContent : "" };
    })]);
    expect(then).toEqual({ drawn: false, said: "" });
  });
}
