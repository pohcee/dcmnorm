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
    for (const [name, geometry] of [["square pixels", {}], ["pixels twice as high as wide", { rowMm: 4, colMm: 2 }]]) {
      test(`the image is drawn in one place, whatever it is drawn from: ${name}`, async ({ page }, testInfo) => {
        await openGrid(page, testInfo, { ...geometry, ...CORNER });
        const area = await pane(page);
        const at = (p) => placeOf({ ...area, x: 0, y: 0 }, p);
        for (const tier of ["volume", "frame"]) {
          await show(page, 3, tier);
          const [x, y] = await brightFrom(page, at([12.5, 9.5]));
          expect(Math.abs(x - at([5, 4])[0]), `${tier}: column 5 begins at ${x}`).toBeLessThan(1.1);
          expect(Math.abs(y - at([5, 4])[1]), `${tier}: row 4 begins at ${y}`).toBeLessThan(1.1);
        }
        // Through a colour map, which another program draws.
        await show(page, 3, "volume");
        await page.evaluate(() => globalThis.DV.PaneFusion.for(globalThis.DV.viewportGrid.controllers[0]).setBaseColormap("hot-iron"));
        await show(page, 4, "volume");
        const [x, y] = await brightFrom(page, at([12.5, 9.5]));
        expect(Math.abs(x - at([5, 4])[0]), `colour map: column 5 begins at ${x}`).toBeLessThan(1.1);
        expect(Math.abs(y - at([5, 4])[1]), `colour map: row 4 begins at ${y}`).toBeLessThan(1.1);
      });
    }

    test("a frame of a stack's texture is drawn in the same place", async ({ page }, testInfo) => {
      await openGrid(page, testInfo, { modality: "OT", ...CORNER });
      await show(page, 3, "stack");
      const area = await pane(page);
      const at = (p) => placeOf({ ...area, x: 0, y: 0 }, p);
      const [x, y] = await brightFrom(page, at([12.5, 9.5]));
      expect(Math.abs(x - at([5, 4])[0])).toBeLessThan(1.1);
      expect(Math.abs(y - at([5, 4])[1])).toBeLessThan(1.1);
    });

    for (const size of ["a whole pane", "a pane under 256 px"]) {
      test(`MPR: the plane drawn, the value under the pointer and the patient's place agree in ${size}`, async ({ page }, testInfo) => {
        await openGrid(page, testInfo, { rowMm: 4, colMm: 2, stepMm: 2.5, origin: [-11, 7, 30] });
        if (size !== "a whole pane") {
          await page.evaluate(() => Object.assign(globalThis.DV.viewportGrid.controllers[0].$root.find(".viewport-area")[0].style, { width: "210px", height: "170px", flex: "none" }));
          await page.waitForTimeout(700);
        }
        await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].setMprView("coronal"));
        await page.waitForFunction(() => { const m = globalThis.DV.viewportGrid.controllers[0].mprController; return m.active && m.gpuMode && !m.buildingVolume; }, null, { timeout: 30000 });
        // The plane through the centres of row 7.
        await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].mprController.setDepthFromPatientPoint([0, 7 + 7 * 4, 0]));
        const area = await pane(page);
        // Fitted as the viewer fits it: the whole volume's width (16 x 2 mm) and height (9 steps of 2.5 mm) in the pane, its
        // middle in the middle of the pane; the patient's left is on the right, the head at the top.
        const view = [Math.max(Math.floor(area.width), 256), Math.max(Math.floor(area.height), 256)];
        const mm = Math.max(32 / view[0], 22.5 / view[1]) / Math.min(area.width / view[0], area.height / view[1]);
        const placeAt = (c, k) => [area.x + area.width / 2 + ((c - 8) * 2) / mm, area.y + area.height / 2 - ((k - 5) * 2.5) / mm];
        const inside = [[0, 4], [3, 2], [7, 6], [12, 7], [15, 5]].flatMap(([c, k]) => [[0.06, 0.06], [0.94, 0.94]].map(([u, v]) => ({ c, k, at: [c + u, k + v] })));
        const seen = await probeAt(page, inside.map((p) => placeAt(...p.at)));
        expect(seen).toEqual(inside.map(({ c, k }) => valueOf(c, 7, k)));
        // In the middle column of the pane (column 8's left edge), the value is 4.5 slices' where slices 4 and 5 meet (k = 5):
        // with the window there, the plane is bright from the last slice (the head, at the top) down to it.
        const turns = await page.evaluate(async () => {
          const c = globalThis.DV.viewportGrid.controllers[0];
          c.updateWindowLevel(4.5 * 192 + 7 * 16 + 7.5, 4);
          await new Promise((r) => requestAnimationFrame(r));
          const canvas = c.getGpuCanvasElement();
          const k = canvas.width / c.$root.find(".viewport-area")[0].getBoundingClientRect().width;
          const g = new OffscreenCanvas(canvas.width, canvas.height).getContext("2d");
          c.mprController._drawGpuPlane();
          g.drawImage(canvas, 0, 0);
          const { data } = g.getImageData(Math.floor(canvas.width / 2), 0, 1, canvas.height);
          let top = 0;
          while (top < canvas.height && data[4 * top] < 128) top += 1;
          let y = top;
          while (y < canvas.height && data[4 * y] >= 128) y += 1;
          return { head: top / k, middle: y / k };
        });
        expect(Math.abs(turns.middle - (placeAt(8, 5)[1] - area.y))).toBeLessThan(1.1);
        // The plane ends where the last slice does (k = 10).
        expect(Math.abs(turns.head - Math.max(0, placeAt(8, 10)[1] - area.y))).toBeLessThan(1.1);
      });
    }
  });
}

for (const dpr of [1, 2]) {
  test.describe(`3D at ${dpr} device pixel${dpr > 1 ? "s" : ""} per px`, () => {
    test.use({ deviceScaleFactor: dpr });
    test("the volume is as large as its mm per px says", async ({ page }, testInfo) => {
      await openGrid(page, testInfo, { value: () => 1000 });
      const seen = await page.evaluate(async () => {
        const c = globalThis.DV.viewportGrid.controllers[0];
        await c.toggleVolumeRendering();
        const mpr = c.mprController;
        for (let i = 0; i < 200 && (mpr.buildingVolume || !mpr.gpuMode); i += 1) await new Promise((r) => setTimeout(r, 50));
        mpr.setVolumePreset(mpr.getVolumePresets().find((p) => p.mode === "mip").id);
        mpr.setWindowLevel(0, 20);
        const canvas = c.getGpuCanvasElement();
        // At rest, and as it is drawn while it is dragged.
        const widths = ["full", "interactive"].map((quality) => {
          mpr._drawGpuVolume(quality);
          const g = new OffscreenCanvas(canvas.width, canvas.height).getContext("2d");
          g.drawImage(canvas, 0, 0);
          const row = g.getImageData(0, Math.floor(canvas.height / 2), canvas.width, 1).data;
          let lit = 0;
          for (let x = 0; x < canvas.width; x += 1) lit += row[4 * x] >= 128 ? 1 : 0;
          return (lit * c.$root.find(".viewport-area")[0].getBoundingClientRect().width) / canvas.width;
        });
        return { widths, mm: mpr.spacingMm };
      });
      // From the front: 16 columns of 3 mm.
      for (const width of seen.widths) expect(Math.abs(width - (16 * 3) / seen.mm)).toBeLessThan(2.5);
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

// Pane 0's lit part, the sides in CSS px from the pane's left and top edge; null: nothing is.
const litBox = (page) =>
  page.evaluate(() => {
    const c = globalThis.DV.viewportGrid.controllers[0];
    const canvas = c.getGpuCanvasElement();
    const k = canvas.width / c.$root.find(".viewport-area")[0].getBoundingClientRect().width;
    const g = new OffscreenCanvas(canvas.width, canvas.height).getContext("2d");
    g.drawImage(canvas, 0, 0);
    const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
    const box = { left: Infinity, top: Infinity, right: -1, bottom: -1 };
    for (let y = 0; y < canvas.height; y += 1) {
      for (let x = 0; x < canvas.width; x += 1) {
        if (data[4 * (y * canvas.width + x)] < 128) continue;
        box.left = Math.min(box.left, x);
        box.top = Math.min(box.top, y);
        box.right = Math.max(box.right, x + 1);
        box.bottom = Math.max(box.bottom, y + 1);
      }
    }
    return box.right < 0 ? null : Object.fromEntries(Object.entries(box).map(([side, v]) => [side, v / k]));
  });

const toMpr = async (page, view) => {
  await page.evaluate((v) => globalThis.DV.viewportGrid.controllers[0].setMprView(v), view);
  await page.waitForFunction(() => { const m = globalThis.DV.viewportGrid.controllers[0].mprController; return m.active && m.gpuMode && !m.buildingVolume; }, null, { timeout: 30000 });
};

// 3D of pane 0, every voxel of the volume on its way lit. The toolbar of 3D is higher than the one before it and the pane
// lower by as much: the canvas follows a moment later, and an area that was measured before is not the pane's any more.
const to3d = async (page) => {
  await page.evaluate(async () => {
    const c = globalThis.DV.viewportGrid.controllers[0];
    await c.toggleVolumeRendering();
    const mpr = c.mprController;
    for (let i = 0; i < 200 && (mpr.buildingVolume || !mpr.gpuMode); i += 1) await new Promise((r) => setTimeout(r, 50));
    mpr.setVolumePreset(mpr.getVolumePresets().find((p) => p.mode === "mip").id);
    mpr.setWindowLevel(0, 20);
    mpr._drawGpuVolume("full");
  });
  await filled(page);
};

// Pane 0's picture is drawn at the size that the pane has now.
const filled = (page) =>
  page.waitForFunction(() => {
    const canvas = globalThis.DV.viewportGrid.controllers[0].getGpuCanvasElement();
    const { clientWidth, clientHeight } = canvas.parentElement;
    return canvas.width === Math.round(clientWidth * devicePixelRatio) && canvas.height === Math.round(clientHeight * devicePixelRatio);
  });

const resizePane = async (page, width, height) => {
  await page.evaluate(([w, h]) => Object.assign(globalThis.DV.viewportGrid.controllers[0].$root.find(".viewport-area")[0].style, { width: `${w}px`, height: `${h}px`, flex: "none" }), [width, height]);
  await page.waitForTimeout(700);
};

const FULL = { value: () => 1000 };

test("every draw of an image's own texture puts it in one place: the first, one of another image, one of another window", async ({ page }, testInfo) => {
  const expectPlace = async (what) => {
    const area = await pane(page);
    const [wantX, wantY] = placeOf({ ...area, x: 0, y: 0 }, [5, 4]);
    const [x, y] = await brightFrom(page, placeOf({ ...area, x: 0, y: 0 }, [12.5, 9.5]));
    expect(Math.abs(x - wantX), `${what}: column 5 begins at ${x}`).toBeLessThan(1.1);
    expect(Math.abs(y - wantY), `${what}: row 4 begins at ${y}`).toBeLessThan(1.1);
  };
  const lastDraw = () => page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].mprController.gpuRenderer._lastDraw.method);
  const rewindow = async (width) => {
    await page.evaluate(async (w) => {
      const c = globalThis.DV.viewportGrid.controllers[0];
      c.updateWindowLevel(500, w);
      await c.renderCurrentSeriesImage();
    }, width);
  };
  // In the files' own window (40), the same corner about it.
  await openGrid(page, testInfo, { modality: "OT", value: (c, r) => CORNER.value(c, r) - 460 });
  expect(await lastDraw()).toBe("drawStackFrame");
  await expectPlace("a stack's first picture");
  await openGrid(page, testInfo, { modality: "OT", ...CORNER });
  await show(page, 3, "stack");
  await expectPlace("a stack's next image");
  await openGrid(page, testInfo, CORNER);
  await show(page, 3, "frame");
  await expectPlace("an image's first picture");
  await rewindow(40);
  expect(await lastDraw()).toBe("drawFrame");
  await expectPlace("an image in another window");
});

test("what is drawn from the volume ends where the image and the scan end", async ({ page }, testInfo) => {
  // 16 columns of 2 mm, 12 rows of 4 mm, 10 slices of 2.5 mm: each reaches half of its own size from its centre.
  await openGrid(page, testInfo, { rowMm: 4, colMm: 2, stepMm: 2.5, origin: [-11, 7, 30], ...FULL });
  const near = (box, middle, size, what) => {
    expect(box, what).not.toBeNull();
    expect(Math.abs(box.right - box.left - size[0]), `${what}: ${box.right - box.left} wide, for ${size[0]}`).toBeLessThan(1.6);
    expect(Math.abs(box.bottom - box.top - size[1]), `${what}: ${box.bottom - box.top} high, for ${size[1]}`).toBeLessThan(1.6);
    expect(Math.abs((box.right + box.left) / 2 - middle[0]), `${what}: its middle`).toBeLessThan(1.1);
    expect(Math.abs((box.bottom + box.top) / 2 - middle[1]), `${what}: its middle`).toBeLessThan(1.1);
  };
  const area = await pane(page);
  const middle = [area.width / 2, area.height / 2];
  const fit = Math.min(area.width / COLUMNS, area.height / ROWS);
  for (const tier of ["frame", "volume"]) {
    for (const k of [0, SLICES - 1]) {
      await show(page, k, tier);
      near(await litBox(page), middle, [COLUMNS * fit, ROWS * fit], `slice ${k} from the ${tier}`);
    }
  }
  await toMpr(page, "coronal");
  const draw = (change) =>
    page.evaluate((o) => {
      const c = globalThis.DV.viewportGrid.controllers[0];
      const m = c.mprController;
      Object.assign(m, { origin: [4, 29, 41.25], windowCenter: 500, windowWidth: 20, spacingMm: 0.15, slabThicknessMm: 0 }, o);
      m._drawGpuPlane();
    }, change);
  const fusionOn = () => page.evaluate(() => globalThis.DV.PaneFusion.for(globalThis.DV.viewportGrid.controllers[0]).setBaseColormap("hot-iron"));
  for (const what of ["plane", "coloured plane"]) {
    if (what !== "plane") await fusionOn();
    for (const slabThicknessMm of [0, 6]) {
      // Across the patient and along the slices, then along the slices and down the patient.
      await draw({ rowDir: [1, 0, 0], colDir: [0, 0, -1], slabThicknessMm });
      near(await litBox(page), middle, [32 / 0.15, 25 / 0.15], `${what}, slab ${slabThicknessMm}`);
      await draw({ rowDir: [0, 0, -1], colDir: [0, 1, 0], slabThicknessMm });
      near(await litBox(page), middle, [25 / 0.15, 48 / 0.15], `${what} along the slices, slab ${slabThicknessMm}`);
    }
    // A plane on the very edge of the first or the last slice (2.5 mm of them, from 28.75 to 53.75) is whole.
    for (const z of [28.75, 53.75]) {
      await draw({ rowDir: [1, 0, 0], colDir: [0, 1, 0], origin: [4, 29, z] });
      near(await litBox(page), middle, [32 / 0.15, 48 / 0.15], `${what} at ${z} mm`);
      expect(await probeAt(page, [[area.x + middle[0] + 20, area.y + middle[1] + 30]]), `the value at ${z} mm`).toEqual([1000]);
    }
    for (const z of [28.7, 53.8]) {
      await draw({ rowDir: [1, 0, 0], colDir: [0, 1, 0], origin: [4, 29, z] });
      expect(await litBox(page), `${what} at ${z} mm`).toBeNull();
      expect(await probeAt(page, [[area.x + middle[0] + 20, area.y + middle[1] + 30]]), `the value at ${z} mm`).toEqual([null]);
    }
  }
  await page.evaluate(() => globalThis.DV.PaneFusion.for(globalThis.DV.viewportGrid.controllers[0]).setBaseColormap(null));
  await to3d(page);
  const mm = await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].mprController.spacingMm);
  const area3d = await pane(page);
  near(await litBox(page), [area3d.width / 2, area3d.height / 2], [32 / mm, 25 / mm], "3D from the front");
});

test("a plane on the very edge of an oblique volume is whole, whatever the rounding", async ({ page }, testInfo) => {
  const [c, s] = [Math.cos(0.37), Math.sin(0.37)];
  const g = { rowMm: 0.7, colMm: 0.9, stepMm: 1.3, rowDir: [c, s, 0], colDir: [-s * 0.8, c * 0.8, 0.6], origin: [-213.37, 187.91, -1033.13] };
  await openGrid(page, testInfo, { ...g, ...FULL });
  await toMpr(page, "axial");
  const normal = [0, 1, 2].map((i) => g.rowDir[(i + 1) % 3] * g.colDir[(i + 2) % 3] - g.rowDir[(i + 2) % 3] * g.colDir[(i + 1) % 3]);
  const size = [16 * g.colMm, 12 * g.rowMm, 10 * g.stepMm];
  const axes = [g.rowDir, g.colDir, normal];
  // The volume's corner, half a voxel before the first voxel's centre each way.
  const corner = [0, 1, 2].map((i) => g.origin[i] - (g.rowDir[i] * g.colMm + g.colDir[i] * g.rowMm + normal[i] * g.stepMm) / 2);
  for (const across of [0, 1, 2]) {
    const [right, down] = [0, 1, 2].filter((a) => a !== across);
    for (const end of [0, 1]) {
      const origin = corner.map((v, i) => v + axes[right][i] * (size[right] / 2) + axes[down][i] * (size[down] / 2) + axes[across][i] * size[across] * end);
      const dark = await page.evaluate(([o, rowDir, colDir, w, h]) => {
        const c0 = globalThis.DV.viewportGrid.controllers[0];
        const m = c0.mprController;
        Object.assign(m, { origin: o, rowDir, colDir, windowCenter: 500, windowWidth: 20, spacingMm: 0.05, slabThicknessMm: 0 });
        m._drawGpuPlane();
        const canvas = c0.getGpuCanvasElement();
        const ctx = new OffscreenCanvas(canvas.width, canvas.height).getContext("2d");
        ctx.drawImage(canvas, 0, 0);
        // All of it but its outermost 2 px.
        const { data } = ctx.getImageData(Math.ceil((canvas.width - w) / 2) + 2, Math.ceil((canvas.height - h) / 2) + 2, Math.floor(w) - 4, Math.floor(h) - 4);
        let n = 0;
        for (let i = 0; i < data.length; i += 4) n += data[i] < 128 ? 1 : 0;
        return n;
      }, [origin, axes[right], axes[down], size[right] / 0.05, size[down] / 0.05]);
      expect(dark, `dark px on side ${end} across axis ${across}`).toBe(0);
    }
  }
});

test("3D in a pane under 256 px follows the pointer, and its zoom is the one on screen", async ({ page }, testInfo) => {
  await openGrid(page, testInfo, FULL);
  for (const [width, height] of [[300, 128], [210, 170], [420, 400]]) {
    await resizePane(page, width, height);
    if (!(await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0]._isVolumeRendering()))) await to3d(page);
    await page.evaluate(() => {
      const c = globalThis.DV.viewportGrid.controllers[0];
      const m = c.mprController;
      m.resetVolumeView();
      m.setWindowLevel(0, 20);
      m.zoomVolumeBy(0.6);
      c.setViewerToolMode("pan");
    });
    await page.waitForTimeout(400);
    const area = await pane(page);
    const before = await litBox(page);
    // 16 columns of 3 mm: as acquired, one px each.
    const percent = parseInt(await page.locator(".viewport-pane").first().locator(".hud-zoom").textContent(), 10);
    expect(Math.abs((percent / 100) * 16 - (before.right - before.left)), `${width} x ${height}: ${percent}%`).toBeLessThan(1.6);
    const [x, y] = [Math.round(area.x + area.width / 2), Math.round(area.y + area.height / 2)];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y - 5, { steps: 4 });
    await page.mouse.move(x + 20, y - 12, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    const after = await litBox(page);
    expect(Math.abs(after.left - before.left - 20), `${width} x ${height}: ${after.left - before.left} to the right`).toBeLessThan(1.1);
    expect(Math.abs(after.top - before.top + 12), `${width} x ${height}: ${after.top - before.top} down`).toBeLessThan(1.1);
  }
});

for (const [width, height] of [[300, 128], [210, 170], [128, 300], [420, 400]]) {
  test(`the zoom shown in a pane of ${width} x ${height} px is the one on screen, in 2D and in MPR`, async ({ page }, testInfo) => {
    // A block of 6 columns and 6 rows through every slice, all 3 mm: 6 of the source's pixels wide in every plane.
    await openGrid(page, testInfo, { value: (c, r) => (c >= 5 && c < 11 && r >= 3 && r < 9 ? 1000 : 0) });
    const hud = page.locator(".viewport-pane").first().locator(".hud-zoom");
    const px = 6;
    const expectZoom = async (what, wanted = null) => {
      await page.waitForTimeout(400); // the CSS move (viewer.css .viewer-image)
      const box = await litBox(page);
      const drawn = await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].viewerImageState.zoom);
      const onScreen = ((box.right - box.left) * drawn) / px;
      const shown = parseInt(await hud.textContent(), 10) / 100;
      expect(Math.abs(shown - onScreen) * px, `${what}: ${shown} shown, ${onScreen} on screen`).toBeLessThan(1.6);
      if (wanted) expect(Math.abs(onScreen - wanted) * px, `${what}: ${onScreen} on screen for ${wanted}`).toBeLessThan(0.3);
    };
    const controller = (name, ...args) => page.evaluate(([n, a]) => globalThis.DV.viewportGrid.controllers[0][n](...a), [name, args]);
    await resizePane(page, width, height);
    for (const view of ["2d", "axial", "coronal", "sagittal"]) {
      const what = `${width} x ${height}, ${view}`;
      await (view === "2d" ? show(page, 4, "volume") : toMpr(page, view));
      await expectZoom(`${what}, as it opens`);
      await controller("updateWindowLevel", 500, 20);
      await expectZoom(`${what}, after a window`);
      await controller("setZoomToNativeMultiple", 1);
      await expectZoom(`${what}, at 1x`, 1);
      await controller("updateWindowLevel", 500, 30);
      await expectZoom(`${what}, at 1x after a window`, 1);
      await controller("fitToPane");
    }
    // The pane's size changes while a plane is in it.
    await resizePane(page, width + 60, height + 20);
    await expectZoom(`${width} x ${height}, resized`);
  });
}

test.describe("at 1.5 device pixels per px", () => {
  test.use({ deviceScaleFactor: 1.5 });
  test("a length drawn on an MPR plane is the patient's", async ({ page }, testInfo) => {
    // A block of 8 columns of 2 mm and 5 slices of 4 mm: 16 mm wide and 20 mm high from the front.
    await openGrid(page, testInfo, { rowMm: 4, colMm: 2, stepMm: 4, origin: [-11, 7, 30], value: (c, r, k) => (c >= 4 && c < 12 && k >= 3 && k < 8 ? 1000 : 0) });
    await toMpr(page, "coronal");
    await page.evaluate(() => {
      const c = globalThis.DV.viewportGrid.controllers[0];
      c.updateWindowLevel(500, 20);
      globalThis.DV.root.querySelector("#btn-tool-measure").click();
    });
    await page.waitForTimeout(300);
    const area = await pane(page);
    const block = await litBox(page);
    const [midX, midY] = [(block.left + block.right) / 2, (block.top + block.bottom) / 2];
    const svg = page.locator(".viewport-pane").first().locator("svg.viewer-measurements");
    for (const [from, to, mm] of [[[block.left, midY + 25], [block.right, midY + 25], 16], [[midX + 25, block.top], [midX + 25, block.bottom], 20]]) {
      await page.mouse.move(area.x + from[0], area.y + from[1]);
      await page.mouse.down();
      await page.mouse.move(area.x + midX, area.y + midY, { steps: 3 });
      await page.mouse.move(area.x + to[0], area.y + to[1], { steps: 3 });
      await page.mouse.up();
      const length = svg.locator(".measure-length").last();
      await expect(length.locator(".measure-label")).toHaveText(`${(mm / 10).toFixed(1)} cm`);
      // Finer than the label says it.
      const points = await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].measureOverlay.store().list({}).at(-1).points);
      expect(Math.abs(Math.hypot(...points[0].map((v, i) => v - points[1][i])) - mm)).toBeLessThan(0.2);
    }
  });
});
