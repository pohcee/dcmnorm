// Parametric maps in MPR, fused panes and 3D (src/viewer/gpu-maps.js, segmentation-volume.js), over the ball of test/segmentation-fixtures.mjs: tilted slices that
// are unevenly far apart. Where a map has to be is read from the picture of the images, and its values from the fixture.
const { test, expect } = require("./fixtures");
const { PET, agrees, c, coverage, openBall, pane, pixels, region, settle, view } = require("./segment-helpers");

test.beforeEach(() => test.slow());

const TOP = [140, 0, 26]; // of "Blue, white, red"
const PET_FRAME = "1.2.826.0.1.3680043.10.1561.90.8";
const window2 = (page) => c(page, (c) => c.mprController.setWindowLevel(400, 1200));
// Of the first map, once it is read: before, there is no style to change.
async function setStyle(page, change) {
  await page.waitForFunction(() => { const [map] = DV.parametricMaps.all(); return !!map && !!DV.parametricMaps.styleOf(map); });
  expect(await page.evaluate((s) => DV.parametricMaps.setStyle(DV.parametricMaps.all()[0].id, s), change)).toBe(true);
}
const show = (page, on) => page.evaluate((v) => DV.parametricMaps.all().forEach((r) => DV.parametricMaps.setVisible(r.id, v)), on);
const ball = (S) => (k, x, y, p) => (S.inBall(p) ? 100 : NaN);
// A value that says which pixel it is of.
const numbered = (k, x, y) => 10000 * k + 100 * y + x;

// The pane has the maps whole.
async function there(page, count = 1) {
  await page.waitForFunction((n) => {
    const { gpuRenderer } = DV.viewportGrid.activeController.mprController;
    const { segments } = gpuRenderer._lastDraw.params;
    const maps = (segments && segments.maps) || [];
    return maps.length === n && maps.every(({ record }) => DV.mapPlanesOnGpu(gpuRenderer, record).size === record.frames[record.at].size);
  }, count, { timeout: 60000 });
  await settle(page);
}
const solid = async (page) => {
  await there(page);
  await setStyle(page, { colormap: "blue-white-red", low: -1, high: 1, opacity: 1 });
};
const compare = (page) => coverage(page, TOP, (on) => show(page, on));
const fuse = async (page) => {
  await c(page, (c) => DV.PaneFusion.for(c).fuseForReader(c.studyEntry, c.studyEntry.seriesList.find((s) => s.modality === "PT")));
  await page.waitForFunction(() => {
    const { overlay } = DV.viewportGrid.activeController._fusion;
    return overlay && overlay.state === "ready";
  }, null, { timeout: 60000 });
};

// The pixel of the images that is nearest to a place of the pane: {k, x, y}, or null outside of them.
async function nearest(page, S, at, isEven = false) {
  const m = await c(page, (c) => { const { origin, rowDir, colDir, spacingMm } = c.mprController; return { origin, rowDir, colDir, spacingMm, ...c.getViewportSize() }; });
  const point = m.origin.map((v, i) => v + (m.rowDir[i] * (at[0] - m.width / 2) + m.colDir[i] * (at[1] - m.height / 2)) * m.spacingMm);
  const { row, column, spacing, z, rows, columns } = S.BALL;
  const dot = (a, b) => a.reduce((n, v, i) => n + v * b[i], 0);
  const normal = [0, 1, 2].map((i) => row[(i + 1) % 3] * column[(i + 2) % 3] - row[(i + 2) % 3] * column[(i + 1) % 3]);
  const away = z.map((_, k) => dot(point.map((v, i) => v - S.ballPoint(k, 0, 0, isEven)[i]), normal));
  const k = away.reduce((best, v, i) => (Math.abs(v) < Math.abs(away[best]) ? i : best), 0);
  const d = point.map((v, i) => v - S.ballPoint(k, 0, 0, isEven)[i]);
  const [x, y] = [dot(d, row) / spacing[1], dot(d, column) / spacing[0]];
  const isOnEdge = [x, y].some((v) => Math.abs(v - Math.floor(v) - 0.5) < 0.06) || away.some((v, i) => i !== k && Math.abs(Math.abs(v) - Math.abs(away[k])) < 0.1);
  const isIn = x > -0.5 && y > -0.5 && x < columns - 0.5 && y < rows - 0.5 && Math.abs(away[k]) < 0.9;
  return isIn && !isOnEdge ? { k, x: Math.round(x), y: Math.round(y) } : null;
}

async function probe(page, [x, y]) {
  const box = await pane(page).locator(".viewport-area").boundingBox();
  await page.mouse.move(box.x + x + 1, box.y + y);
  await page.mouse.move(box.x + x, box.y + y);
  await settle(page);
  return pane(page).locator(".viewport-probe-value").textContent();
}

// For openBall's `before`: the stack doesn't load its volume ahead of the MPR, and the first volume that goes up is all in, but not yet known as
// whole, until release(page).
async function holdUpload(page) {
  await page.evaluate(() => {
    DV.ViewportController.prototype._performGpuUpgrade = async () => {};
    const renderer = DV.GpuVolumeRenderer.prototype;
    const fill = renderer._fillVolumeTexture;
    const go = new Promise((resolve) => { window.__release = resolve; });
    renderer._fillVolumeTexture = async function (...args) {
      renderer._fillVolumeTexture = fill;
      const done = await fill.apply(this, args);
      window.__isHeld = true;
      await go;
      return done;
    };
  });
}
const held = async (page) => {
  await page.waitForFunction(() => window.__isHeld && DV.viewportGrid.activeController.mprController.showsVolume(), null, { timeout: 60000 });
  await settle(page);
  expect(await c(page, (c) => c.mprController.gpuMode)).toBe(false);
};
const release = async (page) => {
  await page.evaluate(() => window.__release());
  await page.waitForFunction(() => { const m = DV.viewportGrid.activeController.mprController; return m.gpuMode && !m.buildingVolume; }, null, { timeout: 60000 });
  await settle(page);
};
// How much of the middle of the pane has the colour of a map that is all TOP.
const covered = async (page) => {
  await pixels(page, "now");
  return page.evaluate(([r, g, b]) => {
    const { data, width, height } = window.__p.now;
    let n = 0;
    for (let y = -10; y < 10; y++) for (let x = -10; x < 10; x++) {
      const i = 4 * (((height >> 1) + y) * width + (width >> 1) + x);
      n += [r, g, b].every((v, j) => Math.abs(data[i + j] - v) < 4);
    }
    return n / 400;
  }, TOP);
};

// For openBall's `before`: what is read of maps and segments of the files waits, from the first question on ("all") or for the pixels ("frames"), until letThrough(page).
const holdReading = (what) => (page) => page.evaluate((what) => {
  const go = new Promise((resolve) => { window.__letThrough = resolve; });
  window.__asked = 0;
  const isHeld = (name) => (what === "frames" ? /^studies\.(parametricMapFrames|segmentationFrames|surfaces|structureSet)$/ : /^studies\.(parametricMap|segmentation|surfaces|structureSet)/).test(name);
  for (const name of ["parametricMaps", "segmentations"]) {
    let store = null;
    Object.defineProperty(DV, name, { configurable: true, enumerable: true, get: () => store, set: (v) => {
      store = v;
      if (!v || !v.source) return;
      const ask = v.source.wsRequest.bind(v.source);
      v.source = Object.assign(Object.create(v.source), { wsRequest: async (of, ...rest) => {
        if (isHeld(of)) {
          window.__asked += 1;
          await go;
        }
        return ask(of, ...rest);
      } });
    } });
  }
}, what);
const letThrough = async (page) => {
  await expect.poll(() => page.evaluate(() => window.__asked)).toBeGreaterThan(0);
  await page.evaluate(() => window.__letThrough());
};

for (const plane of ["axial", "coronal"]) {
  test(`MPR: the first ${plane} plane, there before the volume is whole, keeps the scale and the values`, async ({ page }, testInfo) => {
    await openBall(page, testInfo, { before: holdUpload, maps: (S, wasm) => [S.ballMap(wasm, numbered)] });
    await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(1);
    await setStyle(page, { colormap: "blue-white-red", low: -1, high: 1, opacity: 1 });
    await c(page, (c, v) => void c.setMprView(v), plane);
    await held(page);
    const isThere = async () => {
      await c(page, (c) => c.segmentationLayer.render()); // as any change of a map, a tool or a measurement does
      await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(1, { timeout: 1000 });
      const { width, height } = await c(page, (c) => c.getViewportSize());
      expect(await probe(page, [Math.round(width / 2) + 3, Math.round(height / 2) + 2])).toMatch(/Diffusion \d+(\.\d+)? mm²\/s$/);
      // It is in the picture of the volume, and not over it a second time.
      expect(await pane(page).locator(".viewer-seg-canvas").evaluateAll((all) => all.filter((el) => el.style.display !== "none").length)).toBe(0);
    };
    await isThere();
    // A change meanwhile isn't lost: the plane isn't left as it was drawn.
    await setStyle(page, { colormap: "blue-white-red", low: 9e6, high: 9e7, opacity: 1, below: true });
    await settle(page);
    await release(page);
    await isThere();
    expect(await covered(page)).toBe(0);
    await setStyle(page, { colormap: "blue-white-red", low: -1, high: 1, opacity: 1 });
    expect(await covered(page)).toBe(1);
  });
}

test("fused: an overlay that is ready before the volume is whole comes with its scale, and the map keeps its own", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { before: holdUpload, pet: {}, maps: (S, wasm) => [S.ballMap(wasm, numbered)] });
  await c(page, (c) => void c.setMprView("coronal"));
  await held(page);
  await fuse(page);
  await settle(page);
  await release(page);
  await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(1);
  expect(await c(page, (c) => !!c.mprController.gpuRenderer._lastDraw.params.fusion)).toBe(true);
});

test("MPR: a map that was there before the MPR goes from it when it is hidden, with its scale", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { before: holdReading("all"), maps: (S, wasm) => [S.ballMap(wasm, numbered)] });
  await letThrough(page);
  await setStyle(page, { colormap: "blue-white-red", low: -1, high: 1, opacity: 1 });
  await view(page, "coronal");
  await there(page);
  expect(await covered(page)).toBe(1);
  await show(page, false);
  expect(await covered(page)).toBe(0);
  await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(0);
});

test("MPR: a map is where the images have the ball, in every plane, turned, and in a slab", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { maps: (S, wasm) => [S.ballMap(wasm, ball(S))] });
  // A pixel is a block, as wide as its slice: the images are drawn evenly between theirs.
  for (const name of ["axial", "coronal", "sagittal"]) {
    await view(page, name);
    await window2(page);
    await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
    await solid(page);
    agrees(await compare(page), 0.04);
  }
  await c(page, (c, p) => {
    c.mprController.rotate(33, 21);
    c.mprController.setDepthFromPatientPoint([p[0] + 5, p[1] + 7, p[2] - 4]);
  }, S.BALL.centre);
  agrees(await compare(page), 0.04);
  // In a slab every block that is in it, whole.
  await c(page, (c) => c.setMprSlabThickness(20));
  agrees(await compare(page), 0.06);
});

test("MPR: the value under the pointer and the colour are those of the pixel that is there, and the scale has its unit", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { maps: (S, wasm) => [S.ballMap(wasm, numbered)] });
  await view(page, "coronal");
  await there(page);
  const bar = pane(page).locator(".viewer-map-bar");
  await expect(bar).toHaveCount(1);
  await expect(bar.locator(".fusion-colorbar-unit")).toHaveText("mm²/s");
  let n = 0;
  for (const turn of [null, [33, 21]]) {
    if (turn) await c(page, (c, t) => c.mprController.rotate(...t), turn);
    await setStyle(page, { colormap: "grayscale", low: 0, high: 300000, opacity: 1, below: true });
    await pixels(page, "map");
    const { width, height } = await c(page, (c) => c.getViewportSize());
    for (let i = 0; i < 40; i++) {
      const at = [Math.round(width * (0.25 + 0.5 * ((i * 0.618) % 1))), Math.round(height * (0.25 + (0.5 * (i + 0.5)) / 40))];
      const pixel = await nearest(page, S, [at[0], at[1]]);
      if (!pixel) continue;
      const value = numbered(pixel.k, pixel.x, pixel.y);
      const said = await page.evaluate(([x, y]) => {
        const { maps } = DV.viewportGrid.activeController.segmentationLayer;
        return maps.parts[0].valuesAt([x, y])[0].value;
      }, at);
      expect(said, `${at} ${JSON.stringify(pixel)}`).toBe(value);
      const [grey, expected] = await page.evaluate(([x, y, v]) => {
        const { map } = window.__p;
        const { width } = DV.viewportGrid.activeController.getViewportSize();
        const s = map.width / width;
        const lut = DV.cmBuildLookupTable(DV.cmFindColormap("grayscale"));
        return [map.data[4 * (Math.floor(y * s) * map.width + Math.floor(x * s))], lut[4 * Math.min(255, Math.floor((v / 300000) * 256))]];
      }, [...at, value]);
      expect(Math.abs(grey - expected)).toBeLessThanOrEqual(1);
      n += 1;
    }
  }
  expect(n).toBeGreaterThan(30);
  const { width, height } = await c(page, (c) => c.getViewportSize());
  // The pane zoomed, turned, flipped and moved: the pointer is at the same place of the volume as its pixels are.
  const places = [[0.4, 0.45], [0.55, 0.4], [0.47, 0.6]].map(([x, y]) => [Math.round(width * x), Math.round(height * y)]);
  for (const view of [{ zoom: 1.7 }, { zoom: 1.4, panX: 60, panY: -35 }, { zoom: 0.8, rotation: 90, flipH: true }]) {
    let seen = 0;
    await c(page, async (c, view) => {
      c.viewerImageState = { ...c.viewerImageState, zoom: 1, rotation: 0, flipH: false, flipV: false, panX: 0, panY: 0, ...view };
      c.applyViewerImageState();
      const svg = DV.plgSyncOverlayViewBox(c, DV.plgResolvePaneBasis(c));
      svg.getBoundingClientRect();
      await Promise.all(svg.getAnimations().map((a) => a.finished)); // 90 ms of a transition
    }, view);
    for (const place of places) {
      // The pointer is at whole pixels of the page: `from` is where that is in the plane.
      const { at, from } = await c(page, (c, [x, y]) => {
        const matrix = c.$root.find(".viewport-crosshair-overlay")[0].getScreenCTM();
        const p = new DOMPoint(x, y).matrixTransform(matrix);
        const whole = new DOMPoint(Math.round(p.x), Math.round(p.y));
        const r = c.$root.find(".viewport-area")[0].getBoundingClientRect();
        const back = whole.matrixTransform(matrix.inverse());
        return { at: [whole.x - r.left, whole.y - r.top], from: [back.x, back.y] };
      }, place);
      const pixel = await nearest(page, S, from);
      if (!pixel) continue;
      seen += 1;
      expect(await probe(page, at), JSON.stringify(view)).toMatch(new RegExp(` · Diffusion ${numbered(pixel.k, pixel.x, pixel.y)} mm²/s$`));
    }
    expect(seen).toBeGreaterThan(0);
  }
  await c(page, (c) => {
    c.viewerImageState = { ...c.viewerImageState, zoom: 1, rotation: 0, flipH: false, flipV: false, panX: 0, panY: 0 };
    c.applyViewerImageState();
  });
  // A region: the values are those of the places in it.
  const [mean, spread] = await region(page, "rect", [[width / 2 - 30, height / 2 - 30], [width / 2 + 30, height / 2 + 30]]).then((lines) => lines.slice(-2));
  const [, low, high] = /^Min ([\d.]+)  Max ([\d.]+)$/.exec(spread);
  const corners = [];
  for (let y = -29; y < 30; y += 2) for (let x = -29; x < 30; x += 2) {
    const at = await nearest(page, S, [width / 2 + x, height / 2 + y]);
    if (at) corners.push(numbered(at.k, at.x, at.y));
  }
  // To one slice, which is 10000: one that only the region's edge is in.
  expect(Math.abs(Number(low) - Math.min(...corners))).toBeLessThan(10500);
  expect(Math.abs(Number(high) - Math.max(...corners))).toBeLessThan(10500);
  expect(mean).toMatch(/^≈Diffusion: mean \d+ mm²\/s, SD \d+$/);
  expect(Math.abs(Number(/mean (\d+)/.exec(mean)[1]) / (corners.reduce((a, b) => a + b, 0) / corners.length) - 1)).toBeLessThan(0.03);
  expect(await probe(page, [Math.round(width / 2) + 3, Math.round(height / 2) + 2])).toMatch(/HU · Diffusion \d+ mm²\/s$/);
});

test("MPR: hidden, another opacity, another map of the file, and smooth between pixels", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { maps: (S, wasm) => [S.ballMap(wasm, numbered, { maps: 2 })] });
  await view(page, "coronal");
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
  await there(page);
  const middle = async () => {
    await settle(page);
    return page.evaluate(() => {
      const { width, height } = DV.viewportGrid.activeController.getViewportSize();
      return DV.viewportGrid.activeController.segmentationLayer.maps.parts.flatMap((p) => p.valuesAt([width / 2 + 3, height / 2 + 3]).map((m) => m.value));
    });
  };
  const [first] = await middle();
  await page.evaluate(() => DV.parametricMaps.setMap(DV.parametricMaps.all()[0].id, 1));
  await there(page);
  expect(await middle()).toEqual([first + 1e6]);
  await expect(pane(page).locator(".viewer-map-bar")).toHaveAttribute("title", /^Perfusion: /);
  await setStyle(page, { colormap: "grayscale", low: 1e6, high: 1.3e6, opacity: 1, below: true });
  // How many different neighbours there are along a row: blocks have few.
  const steps = async () => {
    await pixels(page, "now");
    return page.evaluate(() => {
      const { data, width, height } = window.__p.now;
      const x = width >> 1;
      let n = 0;
      for (let y = Math.round(height * 0.3); y < height * 0.7; y++) if (data[4 * (y * width + x)] !== data[4 * ((y - 1) * width + x)]) n += 1;
      return n;
    });
  };
  const blocks = await steps();
  await setStyle(page, { smooth: true });
  expect(await steps()).toBeGreaterThan(1.5 * blocks);
  await show(page, false);
  await settle(page);
  expect(await c(page, (c) => c.mprController.gpuRenderer._lastDraw.params.segments)).toBeNull();
  await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(0);
});

// Slice 15 of the moments, and MPR, whose volume is made of the first: which map of each file is there.
for (const [name, options, wanted] of [
  ["of the first moment alone", { moments: [0], maps: 1 }, { images: [true, false], mpr: true }],
  ["of the second alone", { moments: [1], maps: 1, named: 2 }, { images: [true, true], mpr: true }],
  ["one of each moment, the first shown", { moments: [0, 1], maps: 2, named: 2 }, { images: [true, false], mpr: true }],
  ["one of each moment, the second shown", { moments: [0, 1], maps: 2, named: 2, at: 1 }, { images: [false, true], mpr: false }],
]) {
  test(`a map on a 4D scan, ${name}`, async ({ page }, testInfo) => {
    const S = await openBall(page, testInfo, { twice: true, maps: (S, wasm) => [S.ballMap(wasm, numbered, options)] });
    await page.waitForFunction(() => DV.parametricMaps.all().length && DV.parametricMaps.all()[0].state === "ready");
    await page.evaluate((at) => DV.parametricMaps.setMap(DV.parametricMaps.all()[0].id, at), options.at || 0);
    const images = await page.evaluate(({ series, length }) => {
      const entry = DV.studyStore.getEntry(DV.getStudyUid());
      return [0, 1].map((moment) => {
        const sop = `${series}.${16 + moment * length}`;
        return DV.parametricMaps.shownFor(entry.studyInstanceUID, DV.segmentationImageOf(sop, 0, DV.findInstanceMetadataInStudy(entry.metadata, null, sop))).length === 1;
      });
    }, { series: S.BALL.series, length: S.BALL.z.length });
    expect(images).toEqual(wanted.images);
    await view(page, "coronal");
    await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
    await there(page);
    await setStyle(page, { colormap: "blue-white-red", low: -1, high: 1, opacity: 1 });
    const { covered } = await compare(page);
    expect(covered > 1000, `${covered}`).toBe(wanted.mpr);
    // The reader is told why nothing is there.
    await page.locator("#sidebar-tab-segments").click();
    const said = page.locator("#maps-list [role=status]", { hasText: "it is shown on its images only" });
    await expect(said).toHaveCount(wanted.mpr ? 0 : 1);
    await c(page, (c) => c.exitMpr());
    await expect(said).toHaveCount(0);
  });
}

test("images between the slices that a map has don't show it, whatever the file says of how thick they are", async ({ page }, testInfo) => {
  for (const more of [{}, { sliceThickness: undefined }, { spacingBetweenSlices: 10 }]) {
    const S = await openBall(page, testInfo, { maps: (S, wasm) => [S.ballMap(wasm, numbered, { every: 5, more })] });
    await page.waitForFunction(() => DV.parametricMaps.all().length && DV.parametricMaps.all()[0].state === "ready");
    const on = await page.evaluate(({ series, length }) => {
      const entry = DV.studyStore.getEntry(DV.getStudyUid());
      return Array.from({ length }, (_, k) => k).filter((k) => DV.parametricMaps.shownFor(entry.studyInstanceUID, DV.segmentationImageOf(`${series}.${k + 1}`, 0, DV.findInstanceMetadataInStudy(entry.metadata, null, `${series}.${k + 1}`))).length);
    }, { series: S.BALL.series, length: S.BALL.z.length });
    expect(on, JSON.stringify(more)).toEqual(S.BALL.z.map((_, k) => k).filter((k) => k % 5 === 0));
  }
});

test("a map in another frame of reference is on none of the images, and the tab says so", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { maps: (S, wasm) => [S.ballMap(wasm, numbered, { series: "1.2.826.0.1.3680043.10.1561.90.8", frame: "1.2.826.0.1.3680043.10.1561.90.9" })] });
  await page.waitForFunction(() => DV.parametricMaps.all().length && DV.parametricMaps.all()[0].state === "ready");
  await page.locator("#sidebar-tab-segments").click();
  await expect(page.locator("#maps-list [role=status]")).toHaveText("None of the images that are here is one that it lies on");
});

test("fused: a map on the PET is over the CT too, and over both", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { pet: {}, maps: (S, wasm) => [S.ballMap(wasm, ball(S), { series: PET, every: 2, isEven: true })] });
  await view(page, "coronal");
  expect(await c(page, (c) => c.selectedSeries.modality)).toBe("CT");
  await window2(page);
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
  await solid(page);
  agrees(await compare(page), 0.08); // every other slice: blocks of 4.6 mm
  await fuse(page);
  await there(page);
  await pixels(page, "fused");
  const same = await page.evaluate(([r, g, b]) => {
    const { over, fused } = window.__p;
    const isMap = (d, i) => Math.abs(d[i] - r) < 4 && Math.abs(d[i + 1] - g) < 4 && Math.abs(d[i + 2] - b) < 4;
    let [n, missing] = [0, 0];
    for (let i = 0; i < over.data.length; i += 4) {
      if (!isMap(over.data, i)) continue;
      n += 1;
      if (!isMap(fused.data, i)) missing += 1;
    }
    return { n, missing };
  }, TOP);
  expect(same.n).toBeGreaterThan(3000);
  expect(same.missing).toBe(0);
});

test("registered: a map of the other examination follows its registration, once that is confirmed", async ({ page }, testInfo) => {
  const shift = [9, -6, 12];
  const S = await openBall(page, testInfo, { pet: { frame: PET_FRAME, shift }, maps: (S, wasm) => [S.ballMap(wasm, (k, x, y, p) => (S.inBall(p) ? 100 : NaN), { series: PET, every: 2, isEven: true, frame: PET_FRAME, shift })] });
  await view(page, "coronal");
  await window2(page);
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
  expect(await c(page, (c) => DV.segmentsForVolume(c, null))).toBeNull(); // nobody knows where it is on the CT
  const register = (quality) => c(page, (c, [shift, quality, moving]) => {
    c.paneLink.registration.registry.setEdge({ moving, fixed: "1.2.826.0.1.3680043.10.1561.90.3", matrix: DV.frTranslation(shift.map((v) => -v)), source: "captured", quality }, { force: true });
  }, [shift, quality, PET_FRAME]);
  await register({ unconfirmed: true });
  await fuse(page);
  await settle(page);
  expect(await c(page, (c) => (c.mprController.gpuRenderer._lastDraw.params.segments || { maps: [] }).maps.length)).toBe(0);
  await register(null);
  await c(page, (c) => { c._fusion.overlay.opacity = 0; c._fusion.redraw(); });
  await solid(page);
  agrees(await compare(page), 0.08);
  const value = await c(page, (c) => { const { width, height } = c.getViewportSize(); return c.segmentationLayer.maps.parts[0].valuesAt([width / 2, height / 2])[0].value; });
  expect(value).toBe(100);
});

test("3D: a map is as large as the ball, cut by the crop box, and in a saved picture and movie with its scale", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { maps: (S, wasm) => [S.ballMap(wasm, ball(S))] });
  await view(page, "3d");
  await solid(page);
  const area = async () => {
    await c(page, (c) => c.mprController.settleVolume());
    await pixels(page, "solid");
    return page.evaluate(([r, g, b]) => {
      const { data } = window.__p.solid;
      const m = DV.viewportGrid.activeController.mprController;
      const mm = m.spacingMm / m.gpuRenderer.canvas.width * m.controller.getViewportSize().width;
      let n = 0;
      for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - r) < 4 && Math.abs(data[i + 1] - g) < 4 && Math.abs(data[i + 2] - b) < 4) n += 1;
      return n * mm * mm;
    }, TOP);
  };
  const disc = Math.PI * S.BALL.radius ** 2;
  for (const side of ["anterior", "left", "superior"]) {
    await c(page, (c, s) => c.setVolumeCameraSide(s), side);
    const mm2 = await area();
    expect(Math.abs(mm2 / disc - 1), `${side}: ${mm2} of ${disc}`).toBeLessThan(0.05);
  }
  await expect(pane(page).locator(".viewer-map-bar .fusion-colorbar-unit")).toHaveText("mm²/s");
  // The picture that is saved has the scale: its ramp from the highest colour to the lowest, at the right.
  const ramp = await c(page, async (c) => {
    const { canvas } = await c._composeViewportCanvas();
    const { data, width, height } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    const seen = new Set();
    for (let y = 0; y < height; y++) for (let x = Math.round(width * 0.8); x < width; x++) {
      const i = 4 * (y * width + x);
      if (data[i] < 20 && data[i + 1] > 40 && data[i + 1] < 70 && data[i + 2] > 130) seen.add("low");
      if (data[i] === data[i + 1] && data[i] === data[i + 2] && data[i] > 240) seen.add("text");
    }
    return [...seen].sort();
  });
  expect(ramp).toEqual(["low", "text"]);
  const view3d = await c(page, (c) => { const view = c.mprController.holdVolumeView(); const n = view.maps.length; view.restore(); return n; });
  expect(view3d).toBe(1); // what turnFrames puts the scales of into each frame
  await c(page, (c) => { c.setVolumeCameraSide("superior"); c.setVolumeCrop("rl", "high", 0.5); });
  const cut = await area();
  expect(cut / disc).toBeGreaterThan(0.2);
  expect(cut / disc).toBeLessThan(0.8);
  await page.evaluate(() => DV.viewportGrid.activeController.openMprPanel());
  await page.locator("#vr-segments-select").selectOption("off");
  expect(await area()).toBe(0);
  await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(0);
});

test("a map that code made is in MPR and in 3D also where the source can read none", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  await page.evaluate(async ({ rows, columns, series, n }) => {
    const { parametricMaps: s } = DV;
    Object.defineProperty(Object.getPrototypeOf(s), "canRead", { configurable: true, get: () => false });
    const planes = Array.from({ length: n }, (_, k) => ({ on: { sop: `${series}.${k + 1}`, frame: 0 }, data: new Float32Array(rows * columns).fill(5) }));
    await DV.viewerExtensions.parametricMaps.create({ title: "Made", name: "Made", unit: null, source: { kind: "automatic", name: "Mapnet" }, on: { series }, size: [rows, columns], planes });
  }, { ...S.BALL, n: S.BALL.z.length });
  for (const name of ["coronal", "3d"]) {
    await view(page, name);
    await solid(page);
    await c(page, (c) => c.mprController.settleVolume && c.mprController.settleVolume());
    expect(await covered(page), name).toBe(1);
  }
});

for (const [far, across, size, at, window] of [
  ["a tenth of a millimetre over 400 mm", 5, { rows: 8, columns: 4000, spacing: [13.5, 0.1] }, [3850, 3950], { width: 800, height: 520 }],
  // More steps of 0.05 mm than a ray has: longer ones.
  ["a twentieth of a millimetre over 2 m", 25, { rows: 2000, columns: 200, spacing: [0.05, 10] }, [190, 199]],
]) {
  test(`3D: a finely sampled map is there to the far end of a long ray: ${far}`, async ({ page }, testInfo) => {
    // Thousands of steps at each pixel, which take a minute and more without a graphics card: a small pane, of which only the middle is looked at.
    if (window) await page.setViewportSize(window);
    // Values only near one end of the rows.
    await openBall(page, testInfo, { across, maps: (S, wasm) => [S.ballMap(wasm, (k, x) => (x > at[0] && x < at[1] ? 100 : NaN), { size })] });
    await view(page, "3d");
    await solid(page);
    for (const side of ["left", "right"]) {
      await c(page, (c, s) => c.setVolumeCameraSide(s), side);
      await c(page, (c) => c.mprController.settleVolume());
      expect(await covered(page), side).toBeGreaterThan(0.9);
    }
  });
}

test("going to a map stays with the series that the reader has chosen meanwhile, and is no failure", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { pet: {}, maps: (S, wasm) => [S.ballMap(wasm, numbered, { series: PET, every: 2, isEven: true })] });
  await page.waitForFunction(() => DV.parametricMaps.all().length && DV.parametricMaps.all()[0].state !== "listed" || DV.parametricMaps.all().some((r) => { DV.parametricMaps.describe(r); return false; }));
  await page.locator("#sidebar-tab-segments").click();
  const got = await page.evaluate(async (pet) => {
    const grid = DV.viewportGrid;
    const pane = grid.activeController;
    const { studyEntry: entry } = pane;
    const other = entry.seriesList.findIndex((s) => s.modality === "CT");
    // The images of the map load; before they are there, the reader opens the CT.
    const load = pane.loadStudySeries.bind(pane);
    let isFirst = true;
    pane.loadStudySeries = async (e, i, ...rest) => {
      if (isFirst) {
        isFirst = false;
        await grid.activateSeriesInPane(0, entry.studyInstanceUID, other);
        return undefined;
      }
      return load(e, i, ...rest);
    };
    if (pane.selectedSeries.seriesInstanceUID === pet) await grid.activateSeriesInPane(0, entry.studyInstanceUID, other);
    isFirst = true;
    const [map] = DV.parametricMaps.all();
    const store = await DV.parametricMaps.goTo({ parametricMap: map.id });
    const after = pane.selectedSeries.modality;
    isFirst = true;
    const api = await DV.viewerExtensions.parametricMaps.goTo(map.id);
    return { isMovedOn: store === DV.SEGMENTATION_MOVED_ON, after, api, now: pane.selectedSeries.modality };
  }, PET);
  expect(got).toEqual({ isMovedOn: true, after: "CT", api: false, now: "CT" });
});

test("a style by code goes to the map that it was asked for, and one that is refused changes nothing", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { maps: (S, wasm) => [S.ballMap(wasm, numbered, { maps: 3 })] });
  await page.waitForFunction(() => { const [map] = DV.parametricMaps.all(); return !!map && !!DV.parametricMaps.styleOf(map); });
  const got = await page.evaluate(async () => {
    const s = DV.parametricMaps;
    const [record] = s.all();
    const api = DV.viewerExtensions.parametricMaps;
    const ask = s._ask;
    let go;
    const gate = new Promise((resolve) => { go = resolve; });
    s._ask = async function (...args) { await gate; return ask.apply(this, args); };
    for (const map of record.maps) map.range = null; // it has to be worked out
    record.styles = [record.styles[0]];
    // The second is asked for; meanwhile the reader looks at the third, whose range isn't known either.
    s.setMap(record.id, 1);
    const styling = api.setStyle(record.id, { opacity: 0.25 });
    await new Promise((r) => setTimeout(r, 20));
    s.setMap(record.id, 2);
    go();
    await styling;
    await s.styled(record);
    const styles = [record.at, record.styles[1].opacity, record.styles[2].opacity !== 0.25];
    // One that can't be read is refused, and the map that is shown stays.
    s.setMap(record.id, 0);
    record.styles[1] = undefined;
    record.finding = null;
    s._ask = async () => { s._fail(record, new Error("the disk is gone")); throw new Error("the disk is gone"); };
    const code = await api.setStyle(record.id, { map: 1, opacity: 0.5 }).then(() => "set", (e) => e.code);
    return { styles, code, at: record.at };
  });
  expect(got).toEqual({ styles: [2, 0.25, true], code: "DV_PM_VALUES", at: 0 });
});

// ---- what is read only after the pane was drawn for the last time ----

const LATE = {
  "a map": { maps: (S, wasm) => [S.ballMap(wasm, numbered)] },
  segments: { part: {} },
  contours: { structures: true },
  surfaces: { surfaces: true },
};
for (const [what, options] of Object.entries(LATE)) {
  for (const [where, name, isFused, slab] of [["MPR", "coronal"], ["a slab", "coronal", false, 20], ["a fused pane", "coronal", true], ["3D", "3d"]]) {
    for (const held of ["all", "frames"]) {
      test(`${what} in ${where}, asked ${held === "all" ? "about" : "for its pixels"} before and answered after the last picture was drawn`, async ({ page }, testInfo) => {
        await openBall(page, testInfo, { ...options, pet: isFused ? {} : null, before: holdReading(held) });
        await view(page, name);
        if (slab) await c(page, (c, mm) => c.setMprSlabThickness(mm), slab);
        if (isFused) await fuse(page);
        await c(page, (c) => c.mprController.settleVolume && c.mprController.settleVolume());
        await page.waitForTimeout(300); // nothing of its own is drawn any more
        await pixels(page, "bare");
        await letThrough(page);
        const changed = async (a, b) => page.evaluate(([a, b]) => {
          const [one, two] = [window.__p[a].data, window.__p[b].data];
          let n = 0;
          for (let i = 0; i < one.length; i += 4) n += [0, 1, 2].some((k) => Math.abs(one[i + k] - two[i + k]) > 2);
          return n;
        }, [a, b]);
        await expect.poll(async () => { await pixels(page, "late"); return changed("bare", "late"); }, { timeout: 60000 }).toBeGreaterThan(500);
        // As it is when it is drawn anew with all that there is. In software one picture of a slab can take longer than the usual 10 s.
        await expect.poll(async () => {
          await pixels(page, "late");
          await c(page, (c) => (c.mprController.isVolumeRendering() ? c.mprController._drawGpuVolume("full") : c.mprController._drawGpuPlane()));
          await pixels(page, "anew");
          return changed("late", "anew");
        }, { timeout: 60000 }).toBe(0);
      });
    }
  }
}
