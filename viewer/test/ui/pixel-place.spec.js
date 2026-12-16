// Where a pixel is: the value under the pointer, the image drawn, the crosshair and an MPR plane, each against places worked
// out here from the DICOM attributes alone. A pixel is an area: column c reaches from c to c + 1, its centre (what Image
// Position (Patient) gives for the first one) is c + 0.5. The grid (test/fixtures.mjs gridStack) tells every voxel apart.
const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

const COLUMNS = 16;
const ROWS = 12;
const SLICES = 10;
const valueOf = (c, r, k) => k * 192 + r * 16 + c;

async function openGrid(page, testInfo, ...stacks) {
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  const files = stacks.flatMap((o, i) => F.gridStack(wasm, { series: i + 1, ...o })).map((f) => {
    const path = testInfo.outputPath(f.name);
    fs.writeFileSync(path, f.bytes);
    return path;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, files);
  await landed(page, 0);
}

// Pane `pane` shows its full data, a CT's, MR's or PET's from the series' volume.
const landed = (page, pane) =>
  page.waitForFunction((i) => {
    const c = globalThis.DV?.viewportGrid?.controllers[i];
    if (!c || c._currentDisplayMode !== "client") return false;
    const renderer = c.mprController.gpuRenderer;
    return c.selectedSeries.modality === "OT" ? !!renderer.stackTexture : c.mprController.isResidentVolumeFor(c.selectedSeries);
  }, pane, { timeout: 30000 });

const pane = (page, index = 0) => page.locator(".viewport-pane").nth(index).locator(".viewport-area").boundingBox();

// Slice `k` of pane 0, at `view`, drawn from `tier`: the series' volume, the image's own texture or the stack's.
async function show(page, k, tier, view = {}) {
  const shown = await page.evaluate(async ([slice, from, state]) => {
    const c = globalThis.DV.viewportGrid.controllers[0];
    const mpr = c.mprController;
    const home = c.selectedSeries.seriesInstanceUID;
    mpr._residentVolumeSeriesUid = from === "frame" ? null : home;
    c.navigateSeriesImages(slice - c.selectedSeriesImageIndex);
    c.updateWindowLevel(500, 20);
    await c.renderCurrentSeriesImage();
    for (let i = 0; from === "frame" && i < 100 && mpr.gpuRenderer._lastDraw.method !== "drawFrame"; i += 1) await new Promise((r) => setTimeout(r, 50));
    if (from === "volume") c._gpuFrameTextureKey = null;
    Object.assign(c.viewerImageState, state);
    c.applyViewerImageState();
    await new Promise((r) => setTimeout(r, 250)); // the CSS move (viewer.css .viewer-image)
    return { kind: c._resolveGpuProbeSource()?.kind, draw: mpr.gpuRenderer._lastDraw.method, number: c.selectedSeriesImageIndex };
  }, [k, tier, view]);
  expect(shown).toEqual({ kind: tier, draw: { volume: "drawPlane", frame: "drawFrame", stack: "drawStackFrame" }[tier], number: k });
}

// Window px of image point [x, y] (in pixels from the image's corner) of an image of `columns` x `rows` square pixels
// fitted into `area`, then flipped, turned, zoomed and moved about its middle.
function placeOf(area, [x, y], { zoom = 1, panX = 0, panY = 0, rotation = 0, flipH = false, flipV = false } = {}, columns = COLUMNS, rows = ROWS) {
  const fit = Math.min(area.width / columns, area.height / rows) * zoom;
  const dx = (x - columns / 2) * fit * (flipH ? -1 : 1);
  const dy = (y - rows / 2) * fit * (flipV ? -1 : 1);
  const a = (rotation * Math.PI) / 180;
  return [area.x + area.width / 2 + panX + dx * Math.cos(a) - dy * Math.sin(a), area.y + area.height / 2 + panY + dx * Math.sin(a) + dy * Math.cos(a)];
}

// The number the probe shows at each window point (null: none).
const probeAt = (page, points) =>
  page.evaluate((all) => {
    const c = globalThis.DV.viewportGrid.controllers[0];
    return all.map(([x, y]) => {
      const text = globalThis.DV.pxpProbeAtScreenPoint(c, x, y, "CT");
      return text == null ? null : parseInt(text, 10);
    });
  }, points);

// Four points inside each of some pixels, 0.06 of a pixel from its corners.
const CELLS = [[0, 0], [3, 2], [7, 5], [8, 6], [12, 9], [15, 11]];
const INSIDE = CELLS.flatMap(([c, r]) => [[0.06, 0.06], [0.94, 0.06], [0.06, 0.94], [0.94, 0.94]].map(([u, v]) => ({ c, r, at: [c + u, r + v] })));

const t = Math.PI / 6;
const GEOMETRY = {
  "square pixels": {},
  "pixels twice as high as wide": { rowMm: 4, colMm: 2 },
  "an oblique stack of wide pixels": { rowMm: 2, colMm: 3, rowDir: [Math.cos(t), Math.sin(t), 0], colDir: [0, 0, -1], origin: [-20, 31, 12] },
};
const VIEWS = { plain: {}, "turned, flipped, zoomed and moved": { rotation: 90, flipH: true, zoom: 1.4, panX: 23, panY: -17 }, "turned by 33 degrees": { rotation: 33, flipV: true, zoom: 0.8 } };

for (const [name, geometry] of Object.entries(GEOMETRY)) {
  test(`the value under the pointer is that pixel's, up to its edges, from the volume and from the image: ${name}`, async ({ page }, testInfo) => {
    await openGrid(page, testInfo, geometry);
    const area = await pane(page);
    for (const tier of ["volume", "frame"]) {
      for (const [k, view] of [[3, "plain"], [4, "turned, flipped, zoomed and moved"], [9, "turned by 33 degrees"]]) {
        await show(page, k, tier, { zoom: 1, panX: 0, panY: 0, rotation: 0, flipH: false, flipV: false, ...VIEWS[view] });
        const seen = await probeAt(page, INSIDE.map((p) => placeOf(area, p.at, VIEWS[view])));
        expect(seen, `${tier}, ${view}`).toEqual(INSIDE.map(({ c, r }) => valueOf(c, r, k)));
      }
    }
  });
}

test("the readout beside the pointer changes at the pixel's edge", async ({ page }, testInfo) => {
  await openGrid(page, testInfo, {});
  await show(page, 5, "volume");
  const area = await pane(page);
  const readout = page.locator(".viewport-probe-value").first();
  for (const [c, u] of [[6, 0.9], [7, 0.1], [7, 0.45], [7, 0.9]]) {
    const [x, y] = placeOf(area, [c + u, 4.5]);
    await page.mouse.move(x - 2, y);
    await page.mouse.move(x, y);
    await expect(readout).toHaveText(`${valueOf(c, 4, 5)} HU`);
  }
});

// Bright from column 5 and row 4 on: with the window about the middle, the edge between dark and bright on screen is where
// column 5 and row 4 begin, also when it is drawn by blending the two pixels.
const CORNER = { value: (c, r) => (c >= 5 && r >= 4 ? 1000 : 0) };

// Where pane 0's canvas turns bright, in CSS px from its left and top edge: along the row through (inside) and the column.
const brightFrom = (page, [insideX, insideY]) =>
  page.evaluate(([x0, y0]) => {
    const c = globalThis.DV.viewportGrid.controllers[0];
    const canvas = c.getGpuCanvasElement();
    const box = c.$root.find(".viewport-area")[0].getBoundingClientRect();
    const k = canvas.width / box.width;
    const g = new OffscreenCanvas(canvas.width, canvas.height).getContext("2d");
    g.drawImage(canvas, 0, 0);
    const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
    const bright = (x, y) => data[4 * (Math.floor(y) * canvas.width + Math.floor(x))] >= 128;
    let x = 0;
    while (x < canvas.width && !bright(x, y0 * k)) x += 1;
    let y = 0;
    while (y < canvas.height && !bright(x0 * k, y)) y += 1;
    return [x / k, y / k];
  }, [insideX, insideY]);

for (const dpr of [1, 2]) {
  test.describe(`at ${dpr} device pixel${dpr > 1 ? "s" : ""} per px`, () => {
    test.use({ deviceScaleFactor: dpr });
    test("a frame of a stack's texture is drawn in the same place", async ({ page }, testInfo) => {
      await openGrid(page, testInfo, { modality: "OT", ...CORNER });
      await show(page, 3, "stack");
      const area = await pane(page);
      const at = (p) => placeOf({ ...area, x: 0, y: 0 }, p);
      const [x, y] = await brightFrom(page, at([12.5, 9.5]));
      expect(Math.abs(x - at([5, 4])[0])).toBeLessThan(1.1);
      expect(Math.abs(y - at([5, 4])[1])).toBeLessThan(1.1);
    });
  });
}

test("the crosshair is the same point of the patient in two linked panes of other pixel sizes", async ({ page }, testInfo) => {
  const first = { rowMm: 4, colMm: 2, origin: [0, 0, 0] };
  const second = { rowMm: 1.5, colMm: 2.5, origin: [-6, 8, 0] };
  await openGrid(page, testInfo, first, second);
  await page.evaluate(() => { globalThis.DV.viewportGrid.setLayout("1x2"); globalThis.DV.viewportGrid.setActiveIndex(1); });
  await page.locator(".thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 2$/ }) }).click();
  await landed(page, 1);
  await page.evaluate(() => { globalThis.DV.viewportGrid.setLinkEnabled(true); globalThis.DV.viewportGrid.setActiveIndex(0); });
  await page.waitForTimeout(700);
  const area = await pane(page, 0);
  for (const at of [[5.2, 4.7], [8, 5], [9.95, 5.05]]) {
    const point = [0 + (at[0] - 0.5) * first.colMm, 0 + (at[1] - 0.5) * first.rowMm];
    const there = [(point[0] - second.origin[0]) / second.colMm + 0.5, (point[1] - second.origin[1]) / second.rowMm + 0.5];
    const marks = await page.evaluate(([x, y]) => {
      const { controllers, paneLink } = globalThis.DV.viewportGrid;
      paneLink.handlePaneInteraction(controllers[0], "crosshair-click", { point: globalThis.DV.plgScreenPointToPatient(controllers[0], x, y) });
      return { point: paneLink.crosshairs[0].point, marks: controllers.map((c) => {
        const arms = c.$root.find(".viewport-crosshair-overlay .crosshair-point line").toArray().map((l) => ["x1", "y1"].map((n) => Number(l.getAttribute(n))));
        return [0, 1].map((i) => (Math.min(...arms.map((a) => a[i])) + Math.max(...arms.map((a) => a[i]))) / 2);
      }) };
    }, placeOf(area, at));
    for (const i of [0, 1]) {
      expect(Math.abs(marks.point[i] - point[i]), `the point's ${"xy"[i]}, mm`).toBeLessThan(0.05);
      expect(Math.abs(marks.marks[0][i] - at[i]), "the clicked pane's marker, px").toBeLessThan(0.05);
      expect(Math.abs(marks.marks[1][i] - there[i]), "the other pane's marker, px").toBeLessThan(0.05);
    }
  }
});

test("a fused overlay's value is the overlay's voxel at that place", async ({ page }, testInfo) => {
  const pet = { modality: "PT", rowMm: 4, colMm: 3, origin: [1, -2, 0] };
  await openGrid(page, testInfo, { rowMm: 2, colMm: 2 }, pet);
  const state = await page.evaluate(async () => {
    const { controllers } = globalThis.DV.viewportGrid;
    const c = controllers[0];
    const entry = c.studyEntry;
    const fusion = globalThis.DV.PaneFusion.for(c);
    await fusion.startOverlay(entry, entry.seriesList.find((s) => s.modality === "PT"));
    for (let i = 0; i < 100 && fusion.overlay?.state !== "ready"; i += 1) await new Promise((r) => setTimeout(r, 50));
    return fusion.overlay?.state;
  });
  expect(state).toBe("ready");
  await show(page, 6, "volume");
  const area = await pane(page);
  const voxels = [[2, 1], [5, 3], [9, 5]];
  // 0.06 of a PET voxel from its edges, in patient mm, then in the CT's pixels.
  const inside = voxels.flatMap(([c, r]) => [[0.06, 0.06], [0.94, 0.94]].map(([u, v]) => ({ c, r, at: [((c + u - 0.5) * 3 + 1) / 2 + 0.5, ((r + v - 0.5) * 4 - 2) / 2 + 0.5] })));
  const seen = await page.evaluate((points) => points.map(([x, y]) => globalThis.DV.viewportGrid.controllers[0]._fusion.probeSuffix(x, y)), inside.map((p) => placeOf(area, p.at)));
  expect(seen.map((s) => Number(/(\d+)(?:\.\d+)?\D*$/.exec(s)?.[1]))).toEqual(inside.map(({ c, r }) => valueOf(c, r, 6)));
});
