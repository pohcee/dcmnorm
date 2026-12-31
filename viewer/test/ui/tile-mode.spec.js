const { test, expect } = require("./fixtures");
const { openPhantom, openKind, openPhantomInTwoLinkedPanes, openFindings } = require("./write-helpers");
// Tile mode (src/viewer/tile-mode.js, tile-grid.js) on the synthetic study A1's 12-slice CT phantom (Series 6).
// The page's global viewportGrid is the debug hook (no window.__dvGrid, see slide-viewer.spec.js).
const line = (page) => page.locator(".viewport-pane.active .hud-subtitle");
const tiles = (page, fn, arg) => page.evaluate(fn, arg);
// Each phantom slice's own signature (test/fixtures.mjs phantomPixels): the rod's radius is 3 + slice % 6, so the
// width of the rod along image row 32 (in image pixels) tells the slices apart. rodWidths reads it from each cell.
const expectedRodWidth = (slice) => {
  let n = 0;
  for (let x = 0; x < 64; x++) if (Math.hypot(x - (31.5 + 64 * 0.12), 32 - 31.5) < 3 + (slice % 6)) n++;
  return n;
};
const rodWidths = (page) => page.evaluate(() => {
  const t = DV.viewportGrid.activeController.tileMode;
  return t._cellRectsForTest().map((r) => {
    const s = Math.min(r.w, r.h) / 64;
    const y = r.y + r.h / 2 + 0.5 * s;
    const row = [];
    // Image x 29..50 holds every radius's rod (centre 39.18, radius up to 8).
    for (let x = Math.floor(r.x + r.w / 2 + (29 - 32) * s); x < r.x + r.w / 2 + (50 - 32) * s; x++) row.push(t._readPixelForTest([x, y])[0]);
    const water = t._readPixelForTest([r.x + r.w / 2 + (24.5 - 32) * s, y])[0];
    const top = Math.max(...row);
    if (top <= water + 30) return 0; // no rod: a blank or wrong cell
    return row.filter((v) => v > (water + top) / 2).length / s;
  });
});
// The widths of two radii differ by 2 image px; the drawn edge (filtered) reads up to about 1 px wider.
const sameRod = (widths, slices) => widths.map((w, i) => Math.abs(w - expectedRodWidth(slices[i])) < 1);

test("2x2 tiles show consecutive images, the wheel moves a row, Page Down and Page Up a page", async ({ page }) => {
  await openPhantom(page); // ui/write-helpers.js: study A1, the 12-slice phantom in the active pane
  await page.locator(".viewport-pane.active [data-hud-menu=navigation]").click();
  await page.getByRole("menuitem", { name: "Tiles" }).hover();
  // A grid choice is a checkbox item, ticked on the current grid (like every other choice list of the pane menus).
  await page.getByRole("menuitemcheckbox", { name: "2×2" }).click();
  await expect(line(page)).toContainText("Images 1–4 / 12");
  await expect(page.locator(".viewport-pane.active .tile-labels .tile-label")).toHaveCount(4);
  await page.keyboard.press("PageDown");
  await expect(line(page)).toContainText("Images 5–8 / 12");
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 120);
  await expect(line(page)).toContainText("Images 7–10 / 12");
  await page.keyboard.press("PageDown");
  await expect(line(page)).toContainText("Images 9–12 / 12"); // clamped: the last page is full
  await page.keyboard.press("PageUp");
  await expect(line(page)).toContainText("Images 5–8 / 12");
  await page.keyboard.press("End");
  await expect(line(page)).toContainText("Images 9–12 / 12");
  await page.keyboard.press("Home");
  await expect(line(page)).toContainText("Images 1–4 / 12");
  await page.keyboard.press("PageDown");
  await expect(line(page)).toContainText("Images 5–8 / 12");
  // the selection stays the first tile's image (scroll/position linking, HUD and prefetch use it)
  expect(await tiles(page, () => DV.viewportGrid.activeController.selectedSeriesImageIndex)).toBe(4);
});

test("tile mode turns off when MPR is turned on, and is not offered on a slide", async ({ page }) => {
  await openPhantom(page);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"))).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.activateMpr("axial"));
  expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode.active)).toBe(false);
  await openKind(page, "slide");
  expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"))).toBe(false);
  const menu = await page.evaluate(() => DV.ViewportContextMenu.buildItems(DV.ViewportContextMenu.readState({ grid: DV.viewportGrid, controller: DV.viewportGrid.activeController })));
  expect(menu.some((item) => item.id === "tiles")).toBe(false);
});

test("each cell draws its own image, labelled with its number, on the tile canvas; the stack canvas is hidden", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.setLayout("1x2")); // cells large enough to measure in
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("3x3"));
  const pane = page.locator(".viewport-pane.active");
  await expect(pane.locator(".tile-labels .tile-label")).toHaveText(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  await expect(pane.locator(".viewer-tile-canvas")).toBeVisible();
  await expect(pane.locator(".viewer-gpu-canvas")).toBeHidden();
  // The tile canvas is never CSS-filtered (the layer inverts in its shader).
  expect(await pane.locator(".viewer-tile-canvas").evaluate((el) => getComputedStyle(el).filter)).toBe("none");
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  const centres = await tiles(page, () => {
    const t = DV.viewportGrid.activeController.tileMode;
    return t._cellRectsForTest().map((r) => t._readPixelForTest([r.x + r.w / 2, r.y + r.h / 2]));
  });
  expect(centres).toHaveLength(9);
  for (const px of centres) expect(Math.max(...px)).toBeGreaterThan(0); // the phantom's rod, not the empty cell
  // Each cell is its own image, in order: the rod's radius differs from slice to slice.
  const widths = await rodWidths(page);
  expect(sameRod(widths, [1, 2, 3, 4, 5, 6, 7, 8, 9]), JSON.stringify(widths)).toEqual(Array(9).fill(true));
  // invert is shared across the grid: every centre changes
  await page.evaluate(() => DV.viewportGrid.activeController.toggleViewerImageInvert());
  const inverted = await tiles(page, () => {
    const t = DV.viewportGrid.activeController.tileMode;
    return t._cellRectsForTest().map((r) => t._readPixelForTest([r.x + r.w / 2, r.y + r.h / 2]));
  });
  inverted.forEach((px, i) => expect(px[0]).toBe(255 - centres[i][0]));
  await expect(page.locator("#btn-tool-crosshair-group")).toBeHidden(); // the tiles kind's toolbar
  await expect(page.locator("#btn-tool-scroll")).toBeVisible();
});

test("turning tile mode off releases its textures and shows the first tile's image in 1x1", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await page.keyboard.press("PageDown");
  await expect(line(page)).toContainText("Images 5–8 / 12");
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => DV.viewportGrid.activeController.tileMode._pinnedForTest())), { timeout: 30000 }).toBe(4);
  // the cells on screen are pinned; the first page's textures stay cached (not pinned) until evicted, and every one goes
  // when tile mode is off
  expect(await tiles(page, () => DV.viewportGrid.activeController.tileMode._textureCountForTest())).toBeGreaterThanOrEqual(4);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x1"))).toBe(true);
  expect(await tiles(page, () => DV.viewportGrid.activeController.tileMode._textureCountForTest())).toBe(0);
  expect(await tiles(page, () => DV.viewportGrid.activeController.tileMode._pinnedForTest())).toBe(0);
  expect(await tiles(page, () => DV.viewportGrid.activeController.tileMode.active)).toBe(false);
  await expect(line(page)).toContainText("Image 5/12");
  await expect(page.locator(".viewport-pane.active .tile-labels .tile-label")).toHaveCount(0);
  await expect(page.locator(".viewport-pane.active .viewer-tile-canvas")).toBeHidden();
  // the 1x1 view shows again, on whichever tier drew it (the GPU canvas or the server's image)
  await expect(page.locator(".viewport-pane.active").locator(".viewer-gpu-canvas:visible, .viewer-image:visible")).toHaveCount(1);
});

test("a cell whose image can't be decoded shows an error mark and says so, never a blank", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/tile-mode/);
  await openPhantom(page);
  // The third image's texture request fails.
  await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const third = DV.getSeriesImageInstances(c.selectedSeries)[2].sopInstanceUID; // eslint-disable-line no-undef
    const original = c.source.wsRequest.bind(c.source);
    c.source.wsRequest = (action, payload) => {
      if (action === "studies.imageTexture" && payload && payload.sopInstanceUID === third) {
        const p = Promise.reject(Object.assign(new Error("decode failed (test)"), { code: "DECODE" }));
        p.requestId = null;
        return p;
      }
      return original(action, payload);
    };
  });
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  const label = page.locator(".viewport-pane.active .tile-labels .tile-label").nth(2);
  await expect(label).toHaveClass(/tile-label-error/, { timeout: 30000 });
  await expect(page.locator("#status-text")).toContainText("Image 3 could not be shown");
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true))).toBe(true);
  const px = await tiles(page, () => {
    const t = DV.viewportGrid.activeController.tileMode;
    const r = t._cellRectsForTest()[2];
    return t._readPixelForTest([r.x + 4, r.y + 4]);
  });
  expect(px).toEqual([128, 0, 0]);
});

test("a W/L drag windows every cell, and scrolling the tiles never repaints the toolbar's kind", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => DV.viewportGrid.activeController.currentWindowWidth))).not.toBe(null);
  // A repaint that showed a control the tiles kind hides would make the kind observer hide it again on every image.
  await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    window.__kindApplied = 0;
    const original = c._applyToolbarKind.bind(c);
    c._applyToolbarKind = () => { window.__kindApplied += 1; return original(); };
  });
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 120);
  await page.keyboard.press("PageDown");
  await expect(line(page)).toContainText("Images 7–10 / 12");
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => window.__kindApplied)).toBe(0);

  const before = await tiles(page, () => ({ c: DV.viewportGrid.activeController.currentWindowCenter, w: DV.viewportGrid.activeController.currentWindowWidth }));
  await page.keyboard.press("w");
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 4 });
  await page.mouse.up();
  const after = await tiles(page, () => DV.viewportGrid.activeController.tileMode.window);
  expect(after).not.toBe(null);
  expect(after.width).toBeGreaterThan(before.w);
  expect(after.center).toBeLessThan(before.c);
  await expect(page.locator(".viewport-pane.active .hud-windowlevel")).toHaveText(`WL ${Math.round(after.center)} / WW ${Math.round(after.width)}`);
});

test("a colour map (fusion) turns tile mode off, and the pane menu then offers no Tiles", async ({ page }) => {
  await openPhantom(page);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("3x3"))).toBe(true);
  const items = () => page.evaluate(() => DV.ViewportContextMenu.buildItems(DV.ViewportContextMenu.readState({ grid: DV.viewportGrid, controller: DV.viewportGrid.activeController })));
  const grids = (await items()).find((item) => item.id === "tiles").items;
  expect(grids.filter((g) => g.checked).map((g) => g.id)).toEqual(["tiles-3x3"]);
  await page.evaluate(() => DV.PaneFusion.for(DV.viewportGrid.activeController).setBaseColormap("jet"));
  expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode.active)).toBe(false);
  expect((await items()).some((item) => item.id === "tiles")).toBe(false);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"))).toBe(false);
});

// ---- Fix round 1 ----

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openA1Series, openFolder, planesInPicture } = require("./write-helpers");
const centres = (page) => page.evaluate(() => {
  const t = DV.viewportGrid.activeController.tileMode;
  return t._cellRectsForTest().map((r) => t._readPixelForTest([r.x + r.w / 2, r.y + r.h / 2]));
});

test("a colour image's tile inverts with the pane's Invert", async ({ page }) => {
  await openA1Series(page, 3); // the synthetic RGB US
  expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"))).toBe(true);
  await expect(page.locator(".viewport-pane.active .tile-labels .tile-label")).toHaveCount(1);
  await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
  const [before] = await centres(page);
  await page.evaluate(() => DV.viewportGrid.activeController.toggleViewerImageInvert());
  const [after] = await centres(page);
  expect(after).toEqual(before.map((v) => 255 - v));
});

test("an image whose overlay plane the source draws into it shows it in a tile, and is rendered again for a new window", async ({ page }) => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-tile-overlay-"));
  try {
    for (const f of F.overlayCtStack(await F.loadWasm())) {
      fs.mkdirSync(path.join(dir, path.dirname(f.name)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.name), f.bytes);
    }
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await planesInPicture(page);
    await openFolder(page, dir);
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    await page.evaluate(() => {
      window.__asked = [];
      const source = DV.viewportGrid.activeController.source;
      const original = source.wsRequest.bind(source);
      source.wsRequest = (action, payload) => {
        if (action === "studies.render" || action === "studies.imageTexture") window.__asked.push({ action, sop: payload.sopInstanceUID, center: payload.windowCenter });
        return original(action, payload);
      };
    });
    // Image points: the middle of the overlay square (0 HU under it), and a point above it (column 24, row 8: -64 HU).
    const inside = [32, 32];
    const outside = [24, 8];
    // What the source's own render (the 1x1 view's) has at those points, at a window.
    const direct = (window) => page.evaluate(async ({ points, w }) => {
      const c = DV.viewportGrid.activeController;
      const inst = DV.getSeriesImageInstances(c.selectedSeries)[0]; // eslint-disable-line no-undef
      const r = await c.source.wsRequest("studies.render", {
        studyInstanceUID: inst.studyInstanceUID, seriesInstanceUID: inst.seriesInstanceUID, sopInstanceUID: inst.sopInstanceUID,
        frameIndex: 0, viewportWidth: 64, viewportHeight: 64, format: "png", ...(w ? { windowCenter: w[0], windowWidth: w[1] } : {}),
      });
      const bitmap = await createImageBitmap(new Blob([r.dataBytes], { type: r.mimeType }));
      const ctx = new OffscreenCanvas(64, 64).getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      return points.map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[0]);
    }, { points: [inside, outside], w: window });
    // The same image points in each tile (the image fitted in its cell).
    const tiled = () => page.evaluate((points) => {
      const t = DV.viewportGrid.activeController.tileMode;
      return t._cellRectsForTest().map((r) => {
        const s = Math.min(r.w, r.h) / 64;
        return points.map(([x, y]) => t._readPixelForTest([r.x + r.w / 2 + (x + 0.5 - 32) * s, r.y + r.h / 2 + (y + 0.5 - 32) * s])[0]);
      });
    }, [inside, outside]);
    const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 12);

    const expected = await direct(null);
    expect(Math.abs(expected[0] - expected[1])).toBeGreaterThan(40); // the overlay stands out where it is drawn
    await page.evaluate(() => { window.__asked = []; });
    expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"))).toBe(true);
    await expect(page.locator(".viewport-pane.active .tile-labels .tile-label")).toHaveCount(2);
    await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
    const shown = await tiled();
    expect(shown).toHaveLength(2);
    shown.forEach((cell) => expect(near(cell, expected), `${cell} vs ${expected}`).toBe(true));
    const asked = await page.evaluate(() => window.__asked.map((r) => r.action));
    expect(asked.filter((a) => a === "studies.imageTexture")).toEqual([]); // the 1x1 view's route: never a bare texture
    expect(asked.filter((a) => a === "studies.render").length).toBe(2);

    // A new window: both cells are rendered again at it, the overlay still burned in.
    const windowed = await direct([0, 100]);
    expect(Math.abs(windowed[1] - expected[1])).toBeGreaterThan(40);
    await page.evaluate(() => { window.__asked = []; DV.viewportGrid.activeController.updateWindowLevel(0, 100); });
    await expect.poll(async () => (await tiled()).map((cell) => near(cell, windowed)), { timeout: 10000 }).toEqual([true, true]);
    const again = await page.evaluate(() => window.__asked.filter((r) => r.action === "studies.render"));
    expect(new Set(again.map((r) => r.sop)).size).toBe(2);
    expect(again.every((r) => r.center === 0)).toBe(true);
    // the old renders were released: one texture per cell
    await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
    expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode._textureCountForTest())).toBe(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a rendered cell's last render is forgotten once it is off screen and its texture has left the cache", async ({ page }) => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-tile-rendered-"));
  try {
    for (const f of F.overlayCtStack(await F.loadWasm(), { count: 4 })) {
      fs.mkdirSync(path.join(dir, path.dirname(f.name)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.name), f.bytes);
    }
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await planesInPicture(page);
    await openFolder(page, dir);
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"))).toBe(true);
    await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
    const first = await page.evaluate(() => [...DV.viewportGrid.activeController.tileMode._rendered.keys()]);
    expect(first).toHaveLength(2); // images 1 and 2 come from the source's render (an overlay plane)
    await page.evaluate(() => DV.viewportGrid.activeController.stepTilePage(1));
    await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
    await page.evaluate((old) => {
      const t = DV.viewportGrid.activeController.tileMode;
      // Images 1 and 2 are off screen; their renders leave the cache (as the LRU would evict them). The next draw forgets them.
      for (const key of old) t.cache.delete(t._rendered.get(key));
      t.render();
    }, first);
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode._rendered.size)).toBe(2);
    const after = await page.evaluate(() => [...DV.viewportGrid.activeController.tileMode._rendered.keys()]);
    expect(after.some((key) => first.includes(key))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("requests for tiles scrolled away are cancelled", async ({ page }) => {
  await openPhantom(page);
  // Texture responses are held until the gate opens, so the first page's requests are still in flight when it scrolls away.
  await page.evaluate(() => {
    const source = DV.viewportGrid.activeController.source;
    const original = source.wsRequest.bind(source);
    const originalCancel = source.cancel.bind(source);
    let open;
    window.__gate = new Promise((resolve) => { open = resolve; });
    window.__openGate = open;
    window.__idsBySop = {};
    window.__cancelled = [];
    source.wsRequest = (action, payload) => {
      const request = original(action, payload);
      // Only the tile mode's own requests: the study's lossless prefetch (it sends a priority) can still be
      // fetching the series on a slow machine.
      if (action !== "studies.imageTexture" || payload.priority != null) return request;
      // Cancelled while it is still being decoded, it rejects before the gate opens: the viewer hears of it through `held`.
      request.catch(() => {});
      const held = new Promise((resolve, reject) => { window.__gate.then(() => request.then(resolve, reject)); });
      held.requestId = request.requestId;
      window.__idsBySop[payload.sopInstanceUID] = request.requestId;
      return held;
    };
    source.cancel = (ids) => { window.__cancelled.push(...ids); return originalCancel(ids); };
  });
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect(line(page)).toContainText("Images 1–4 / 12");
  await expect.poll(() => page.evaluate(() => Object.keys(window.__idsBySop).length)).toBe(4);
  await page.keyboard.press("PageDown");
  await expect(line(page)).toContainText("Images 5–8 / 12");
  const firstPage = await page.evaluate(() => DV.getSeriesImageInstances(DV.viewportGrid.activeController.selectedSeries).slice(0, 4).map((i) => window.__idsBySop[i.sopInstanceUID])); // eslint-disable-line no-undef
  expect(firstPage.every((id) => id != null)).toBe(true);
  await expect.poll(() => page.evaluate((ids) => ids.filter((id) => window.__cancelled.includes(id)).length, firstPage)).toBe(4);
  await page.evaluate(() => window.__openGate());
  // the second page draws, and the cancelled first page left no textures behind
  await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
  expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode._textureCountForTest())).toBe(4);
});

// The first tile's requests are cancelled by somebody else, `times` of them, each once the other tiles have nothing left to
// wait for: no other image's arrival draws the tiles again.
const cancelledByOthers = (page, times) => page.evaluate((n) => {
  const c = DV.viewportGrid.activeController;
  const first = DV.getSeriesImageInstances(c.selectedSeries)[0].sopInstanceUID; // eslint-disable-line no-undef
  const original = c.source.wsRequest.bind(c.source);
  window.__asked = 0;
  c.source.wsRequest = (action, payload) => {
    if (action !== "studies.imageTexture" || payload.priority != null || payload.sopInstanceUID !== first || window.__asked++ >= n) return original(action, payload);
    const request = new Promise((resolve, reject) => {
      const alone = () => {
        const t = c.tileMode;
        if (t._inflight.size > 1 || t._uploading || t._raf) return setTimeout(alone, 10);
        return reject(Object.assign(new Error("Request cancelled"), { code: "CANCELLED" }));
      };
      setTimeout(alone, 10);
    });
    request.requestId = `held-${window.__asked}`;
    return request;
  };
  c.setTileGrid("2x2");
}, times);

test("a tile whose request somebody else cancelled is asked for again", async ({ page }) => {
  await openPhantom(page);
  await cancelledByOthers(page, 1);
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode.isFull)).toBe(true);
  expect(await page.evaluate(() => window.__asked)).toBe(2);
  const widths = await rodWidths(page);
  expect(sameRod(widths, [1, 2, 3, 4]), JSON.stringify(widths)).toEqual([true, true, true, true]);
});

test("a tile whose requests are all cancelled says that it isn't shown, and isn't asked for over and over", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/tile-mode/);
  await openPhantom(page);
  await cancelledByOthers(page, Infinity);
  await expect(page.locator(".viewport-pane.active .tile-labels .tile-label").first()).toHaveClass(/tile-label-error/);
  await expect(page.locator("#status-text")).toContainText("Image 1 could not be shown");
  await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
  expect(await page.evaluate(() => window.__asked)).toBe(2);
});

test("a page turned while the graphics context is lost shows no image of the page before, and says so until it is back", async ({ page }) => {
  await openPhantom(page);
  const brightest = () => page.evaluate(() => {
    const { canvas } = DV.viewportGrid.activeController.tileMode;
    const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    let most = 0;
    for (let i = 0; i < data.length; i += 4) most = Math.max(most, data[i]);
    return most;
  });
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode.isFull)).toBe(true);
  await page.evaluate(() => {
    const { _shared: shared } = DV.viewportGrid.activeController._tileLayer;
    window.__shared = shared;
    // As if the second image were still on its way.
    const { tileMode } = DV.viewportGrid.activeController;
    tileMode._shownImages.delete([...tileMode._shownImages][1]);
    window.__lose = shared.gl.getExtension("WEBGL_lose_context");
    window.__lose.loseContext();
  });
  await expect.poll(() => page.evaluate(() => window.__shared.lost)).toBe(true);
  // What was shown stays: it is still what the labels say. A cell that had no image yet says so.
  const labels = page.locator(".viewport-pane.active .tile-labels .tile-label");
  await expect(labels).toHaveText(["1", "Image 2 can't be drawn at the moment: the graphics processor was reset", "3", "4"]);
  expect(await brightest()).toBeGreaterThan(100);
  await expect(labels.first()).toHaveText("1");
  // An image that is withdrawn meanwhile goes from the canvas, also while nothing can be drawn.
  const blanked = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const sop = DV.getSeriesImageInstances(c.selectedSeries)[0].sopInstanceUID; // eslint-disable-line no-undef
    c._tileMissing = (what, instance) => (instance.sopInstanceUID === sop ? { text: `${what} was withdrawn`, failed: false } : null);
    c.tileMode.contentReplaced(new Set([sop]));
    delete c._tileMissing;
    return [...c.tileMode._labelsEl().children].map((el) => el.textContent.slice(0, 22));
  });
  expect(await brightest()).toBe(0);
  expect(blanked).toEqual(["Image 1 was withdrawn", "Image 2 can't be drawn", "Image 3 can't be drawn", "Image 4 can't be drawn"]);
  await page.keyboard.press("PageDown");
  await expect(line(page)).toContainText("Images 5–8 / 12");
  await expect(labels.first()).toHaveText("Image 5 can't be drawn at the moment: the graphics processor was reset");
  expect(await brightest()).toBe(0);
  await page.evaluate(() => window.__lose.restoreContext());
  await expect(labels.first()).toHaveText("5");
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode.isFull)).toBe(true);
  const widths = await rodWidths(page);
  expect(sameRod(widths, [5, 6, 7, 8]), JSON.stringify(widths)).toEqual([true, true, true, true]);
});

test("a failed tile is tried again when it comes back on screen", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/tile-mode/);
  await openPhantom(page);
  await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const third = DV.getSeriesImageInstances(c.selectedSeries)[2].sopInstanceUID; // eslint-disable-line no-undef
    const original = c.source.wsRequest.bind(c.source);
    window.__failThird = true;
    c.source.wsRequest = (action, payload) => {
      if (window.__failThird && action === "studies.imageTexture" && payload && payload.sopInstanceUID === third) {
        const p = Promise.reject(new Error("decode failed once (test)"));
        p.requestId = null;
        return p;
      }
      return original(action, payload);
    };
  });
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  const label = page.locator(".viewport-pane.active .tile-labels .tile-label").nth(2);
  await expect(label).toHaveClass(/tile-label-error/, { timeout: 30000 });
  await expect(page.locator("#status-text")).toContainText("could not be shown: decode failed once");
  await page.evaluate(() => { window.__failThird = false; });
  await page.keyboard.press("PageDown"); // image 3 leaves the screen
  await expect(line(page)).toContainText("Images 5–8 / 12");
  await page.keyboard.press("PageUp"); // and comes back
  await expect(line(page)).toContainText("Images 1–4 / 12");
  await expect(label).not.toHaveClass(/tile-label-error/, { timeout: 30000 });
  await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
  const [, , third] = await centres(page);
  expect(third).not.toEqual([128, 0, 0]);
  // Image 3 itself, not a blank or error cell.
  expect(Math.max(...third)).toBeGreaterThan(0);
  const widths = await rodWidths(page);
  expect(sameRod([widths[2]], [3]), JSON.stringify(widths)).toEqual([true]);
  // Recovered: the failure's status is gone.
  await expect(page.locator("#status-text")).not.toContainText("could not be shown");
});

test("a pane's slide viewport and tile mode draw with the pane's one tile layer", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "slide", { panes: 2 }); // pane 0 the slide, pane 1 a CT
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(1));
  expect(await page.evaluate(() => DV.viewportGrid.controllers[1].setTileGrid("2x2"))).toBe(true);
  await page.evaluate(() => {
    const slide = DV.viewportGrid.controllers[0];
    const index = slide.studyEntry.seriesList.indexOf(slide.selectedSeries);
    return DV.viewportGrid.activateSeriesInPane(1, slide.studyEntry.studyInstanceUID, index);
  });
  await expect.poll(() => page.evaluate(() => { const s = DV.viewportGrid.controllers[1].slideViewport; return !!(s && s.active); }), { timeout: 30000 }).toBe(true);
  expect(await page.evaluate(() => {
    const c = DV.viewportGrid.controllers[1];
    return c.tileMode.active === false && c.slideViewport._layer === c.tileMode._layer && c.slideViewport._layer === c._tileLayer;
  })).toBe(true);
});

// ---- Task 17: measurements per tile, double-click, linking, K ----

const cellRects = (page) => page.evaluate(() => DV.viewportGrid.activeController.tileMode._cellRectsForTest());
const areaBox = (page) => page.locator(".viewport-pane.active .viewport-area").boundingBox();
const imageSop = (page, imageIndex) => page.evaluate((i) => DV.viewportGrid.activeController.selectedSeries.instances.filter((x) => x.kind === "image")[i].sopInstanceUID, imageIndex);
const lastRecord = (page) => page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.store().list().at(-1));
// The bounding box of the pane's measurement shapes (their lines), in the area's CSS px.
const shapesBox = (page) => page.evaluate(() => {
  const c = DV.viewportGrid.activeController;
  const area = c.$root.find(".viewport-area")[0].getBoundingClientRect();
  const lines = [...c.measureOverlay.svg.querySelectorAll(".measure-line")];
  if (!lines.length) return null;
  const boxes = lines.map((el) => el.getBoundingClientRect());
  return { x0: Math.min(...boxes.map((b) => b.left)) - area.left, y0: Math.min(...boxes.map((b) => b.top)) - area.top, x1: Math.max(...boxes.map((b) => b.right)) - area.left, y1: Math.max(...boxes.map((b) => b.bottom)) - area.top };
});
const inside = (box, r) => box.x0 >= r.x - 1 && box.x1 <= r.x + r.w + 1 && box.y0 >= r.y - 1 && box.y1 <= r.y + r.h + 1;

test("a length drawn in the second tile belongs to that tile's image and is saved as today", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"));
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.keyboard.press("m");
  await page.mouse.click(box.x + rects[1].x + 20, box.y + rects[1].y + 20);
  await page.mouse.click(box.x + rects[1].x + 80, box.y + rects[1].y + 20);
  const rec = await lastRecord(page);
  const second = await page.evaluate(() => DV.viewportGrid.activeController.tileMode.cellPosition(1));
  expect(rec.sopUid).toBe(await imageSop(page, second.imageIndex));
  expect(rec.space).toBe("image");
  expect(rec.frameIndex).toBe(0);
  // Saved as a 1x1 measurement is: the working set (the draft and the GSPS save) takes it, on its own image (a slide's never is).
  const saved = await page.evaluate((id) => DVMeasurementSave.workspaceRecords().find((w) => w.id === id) || null, rec.id);
  expect(saved).toMatchObject({ sop: rec.sopUid, points: rec.points.map((p) => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000]) });
});

test("a length drawn in cell 3 shows in that cell, and in 1x1 on that image with the same image points and value", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.keyboard.press("m");
  await page.mouse.click(box.x + rects[2].x + 30, box.y + rects[2].y + 40);
  await page.mouse.click(box.x + rects[2].x + 110, box.y + rects[2].y + 70);
  const rec = await lastRecord(page);
  expect(rec.sopUid).toBe(await imageSop(page, 2));
  const pane = page.locator(".viewport-pane.active");
  await expect(pane.locator(".viewer-measurements")).toBeVisible();
  expect(inside(await shapesBox(page), rects[2])).toBe(true);
  const tileLabel = await pane.locator(".viewer-measurements .measure-label").textContent();
  // The clicks land on the image points the cell's projection gives them, to the three decimals that are kept and saved.
  const expected = await page.evaluate(([x, y]) => DV.viewportGrid.activeController.measureOverlay.context({ cell: 2 }).projection.toImage([x, y]), [rects[2].x + 30, rects[2].y + 40]);
  expect(rec.points[0][0]).toBe(Math.round(expected[0] * 1000) / 1000);
  expect(rec.points[0][1]).toBe(Math.round(expected[1] * 1000) / 1000);
  await page.keyboard.press("m"); // the measuring tool off: a double-click is the pane's again
  await page.mouse.dblclick(box.x + rects[2].x + 5, box.y + rects[2].y + rects[2].h - 5);
  await expect(pane.locator(".hud-subtitle")).toContainText("3/12");
  const shown = await page.evaluate(() => {
    const o = DV.viewportGrid.activeController.measureOverlay;
    return o.visibleRecords(o.context()).map((r) => ({ id: r.id, points: r.points }));
  });
  expect(shown).toEqual([{ id: rec.id, points: rec.points }]);
  await expect(pane.locator(".viewer-measurements .measure-label")).toHaveText(tileLabel);
});

test("a measurement goes with its image when the tiles scroll, and through the grid's zoom", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.keyboard.press("m");
  await page.mouse.click(box.x + rects[2].x + rects[2].w / 2 - 20, box.y + rects[2].y + rects[2].h / 2);
  await page.mouse.click(box.x + rects[2].x + rects[2].w / 2 + 20, box.y + rects[2].y + rects[2].h / 2);
  expect(inside(await shapesBox(page), rects[2])).toBe(true);
  // One row on: image 3 is now the first cell's, and its length is drawn there.
  await page.evaluate(() => DV.viewportGrid.activeController.tileMode.stepRows(1));
  await expect(page.locator(".viewport-pane.active .hud-subtitle")).toContainText("Images 3–6 / 12");
  await expect.poll(async () => inside(await shapesBox(page), rects[0])).toBe(true);
  // The grid's zoom applies to it in its cell: twice as long on screen, still about the cell's centre.
  const before = await shapesBox(page);
  await page.evaluate(() => { const c = DV.viewportGrid.activeController; c.viewerImageState.zoom = 2; c.applyViewerImageState(); });
  await expect.poll(async () => { const b = await shapesBox(page); return Math.round((b.x1 - b.x0) / (before.x1 - before.x0) * 10) / 10; }).toBeGreaterThan(1.7);
  expect(inside(await shapesBox(page), rects[0])).toBe(true);
  // A cell scrolled off: nothing drawn for the image that left.
  await page.evaluate(() => DV.viewportGrid.activeController.tileMode.stepRows(2));
  await expect.poll(() => shapesBox(page)).toBe(null);
});

test("a drawing that starts in one tile and drags into another stays in its starting tile", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"));
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.keyboard.press("m");
  await page.mouse.move(box.x + rects[0].x + rects[0].w / 2, box.y + rects[0].y + rects[0].h / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + rects[1].x + rects[1].w / 2, box.y + rects[1].y + rects[1].h / 2, { steps: 8 });
  await page.mouse.up();
  const rec = await lastRecord(page);
  expect(rec.sopUid).toBe(await imageSop(page, 0));
  const end = await page.evaluate((p) => DV.viewportGrid.activeController.measureOverlay.context({ cell: 0 }).projection.toScreen(p), rec.points[1]);
  expect(end[0]).toBeLessThanOrEqual(rects[0].x + rects[0].w + 0.01);
  expect(inside(await shapesBox(page), rects[0])).toBe(true);
});

test("double-clicking a tile returns to 1x1 at that image", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.mouse.dblclick(box.x + rects[3].x + 10, box.y + rects[3].y + 10);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode.active)).toBe(false);
  await expect(page.locator(".viewport-pane.active .hud-subtitle")).toContainText("4/12");
  // Not also maximized: the double-click was the tile's.
  await expect(page.locator(".viewport-pane-maximized")).toHaveCount(0);
});

test("a linked 1x1 viewport stepping one image moves the grid by one image", async ({ page }) => {
  await openPhantomInTwoLinkedPanes(page); // ui/write-helpers.js: 1x2 layout, both panes the phantom, both in link group A
  expect(await page.evaluate(() => DV.viewportGrid.controllers[1].setTileGrid("2x2"))).toBe(true);
  expect(await page.evaluate(() => DV.viewportGrid.paneLink.groupOf(DV.viewportGrid.controllers[1]))).toBe("A");
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".viewport-pane").nth(0).locator(".hud-subtitle")).toContainText("2/12");
  await expect(page.locator(".viewport-pane").nth(1).locator(".hud-subtitle")).toContainText("Images 2–5 / 12");
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".viewport-pane").nth(1).locator(".hud-subtitle")).toContainText("Images 3–6 / 12");
});

test("K in tile mode marks the tile under the pointer, else the first tile", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.mouse.move(box.x + rects[3].x + rects[3].w / 2, box.y + rects[3].y + rects[3].h / 2);
  await page.keyboard.press("k");
  await openFindings(page);
  await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
  expect((await page.evaluate(() => DV.KeyImages.items()[0])).sop).toBe(await imageSop(page, 3));
  // Its picture is that tile's, not the grid's.
  await expect(page.locator("#key-images-strip .kis-tile").first()).not.toHaveClass(/no-pic/);
  // The star is the first tile's: not marked.
  await expect(page.locator(".viewport-pane.active .hud-key")).not.toHaveClass(/is-key/);
  // Pointer off the pane: the first tile.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height + 40); // a real mouseleave
  await page.keyboard.press("k");
  await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(2);
  expect((await page.evaluate(() => DV.KeyImages.items()[1])).sop).toBe(await imageSop(page, 0));
  await expect(page.locator(".viewport-pane.active .hud-key")).toHaveClass(/is-key/);
});

test("a tile's measurement projection is the tile's own image transform, rotated, flipped, zoomed and panned", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  const out = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    Object.assign(c.viewerImageState, { zoom: 1.5, panX: 17, panY: -9, rotation: 90, flipH: true });
    c.applyViewerImageState();
    const t = c.tileMode;
    const ctx = c.measureOverlay.context({ cell: 3 });
    // The texture the tile is actually drawn with (its own size, not the image's Columns/Rows).
    const entry = t._held(t._cacheKey(`${ctx.sopUid}:${ctx.frameIndex}`));
    if (!entry) return null;
    const m = t._cellMatrix(t.cellRects()[3], entry, c.viewerImageState, 1);
    const quad = (u, v) => [m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]];
    return { a: ctx.projection.toScreen([0, 0]), b: ctx.projection.toScreen([ctx.imageWidth, ctx.imageHeight]), qa: quad(0, 0), qb: quad(1, 1) };
  });
  expect(out).not.toBe(null);
  for (const k of [0, 1]) {
    expect(out.a[k]).toBeCloseTo(out.qa[k], 2);
    expect(out.b[k]).toBeCloseTo(out.qb[k], 2);
  }
});

// ---- Task 17 fix round 1 ----

test("the pane menu's Mark key image on a right-clicked tile marks that tile's image", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.mouse.click(box.x + rects[3].x + rects[3].w / 2, box.y + rects[3].y + rects[3].h / 2, { button: "right" });
  await page.getByRole("menuitem", { name: /Mark key image/ }).click();
  await expect.poll(() => page.evaluate(() => DV.KeyImages.items().length)).toBe(1);
  expect((await page.evaluate(() => DV.KeyImages.items()[0])).sop).toBe(await imageSop(page, 3));
  // On that tile again the item says Unmark (the first tile, the star's, is not marked).
  await page.mouse.click(box.x + rects[3].x + rects[3].w / 2, box.y + rects[3].y + rects[3].h / 2, { button: "right" });
  await expect(page.getByRole("menuitem", { name: /Unmark key image/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.click(box.x + rects[0].x + rects[0].w / 2, box.y + rects[0].y + rects[0].h / 2, { button: "right" });
  await expect(page.getByRole("menuitem", { name: /^Mark key image/ })).toBeVisible();
});

test("the pane menu's Mark key image marks the right-clicked tile's image even after the grid scrolled under the menu", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.mouse.click(box.x + rects[3].x + rects[3].w / 2, box.y + rects[3].y + rects[3].h / 2, { button: "right" });
  await expect(page.getByRole("menuitem", { name: /Mark key image/ })).toBeVisible();
  // The grid moves a row while the menu is open: cell 3 now shows image 5, and image 3 is in cell 1.
  expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode.stepRows(1))).toBe(true);
  await page.getByRole("menuitem", { name: /Mark key image/ }).click();
  await expect.poll(() => page.evaluate(() => DV.KeyImages.items().length)).toBe(1);
  expect((await page.evaluate(() => DV.KeyImages.items()[0])).sop).toBe(await imageSop(page, 3));
  // Scrolled off the grid entirely: nothing is marked, and the status line says why.
  await page.mouse.click(box.x + rects[2].x + rects[2].w / 2, box.y + rects[2].y + rects[2].h / 2, { button: "right" });
  expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode.stepRows(2))).toBe(true);
  await page.getByRole("menuitem", { name: /Mark key image/ }).click();
  await expect(page.locator("#status-text")).toContainText("no longer on screen");
  expect(await page.evaluate(() => DV.KeyImages.items().length)).toBe(1);
});

test("the pane menu opened between tiles offers no key image item, so it cannot mark the first tile", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  const rects = await cellRects(page);
  const box = await areaBox(page);
  // In the gap between tiles 0 and 1: on no tile.
  const x = box.x + rects[0].x + rects[0].w + 1;
  const y = box.y + rects[0].y + rects[0].h / 2;
  expect(await page.evaluate(([cx, cy]) => DV.viewportGrid.activeController.tileMode.cellAtClient(cx, cy), [x, y])).toBe(-1);
  await page.mouse.click(x, y, { button: "right" });
  await expect(page.getByRole("menuitem", { name: /Fit|Reset/ }).first()).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /key image/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // The HUD star still marks the first tile.
  await page.locator(".viewport-pane.active .hud-key").click();
  await expect.poll(() => page.evaluate(() => DV.KeyImages.items().length)).toBe(1);
  expect((await page.evaluate(() => DV.KeyImages.items()[0])).sop).toBe(await imageSop(page, 0));
});

test("an ROI drawn in a tile says its statistics are in 1x1, and has them there", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.keyboard.press("e");
  await page.mouse.click(box.x + rects[1].x + rects[1].w / 2 - 30, box.y + rects[1].y + rects[1].h / 2 - 20);
  await page.mouse.click(box.x + rects[1].x + rects[1].w / 2 + 30, box.y + rects[1].y + rects[1].h / 2 + 20);
  const pane = page.locator(".viewport-pane.active");
  await expect(pane.locator(".viewer-measurements .measure-label")).toContainText("Statistics in 1×1");
  const rec = await lastRecord(page);
  expect(rec.statsState).toBe(null); // the hint is the label's, never stored
  await page.keyboard.press("e");
  await page.mouse.dblclick(box.x + rects[1].x + 5, box.y + rects[1].y + 5);
  await expect(pane.locator(".hud-subtitle")).toContainText("2/12");
  await expect(pane.locator(".viewer-measurements .measure-label")).not.toContainText("Statistics in 1×1");
  await expect(pane.locator(".viewer-measurements .measure-label")).toContainText(/Mean|No pixel statistics/, { timeout: 30000 });
});

test("a key image marked on a tile stores no zoom or pan and opens fitted in 1x1, even from a tile grid", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await page.evaluate(() => { const c = DV.viewportGrid.activeController; Object.assign(c.viewerImageState, { zoom: 2, panX: 30, panY: -12, rotation: 90, invert: true }); c.applyViewerImageState(); });
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.mouse.move(box.x + rects[3].x + rects[3].w / 2, box.y + rects[3].y + rects[3].h / 2);
  await page.keyboard.press("k");
  await expect.poll(() => page.evaluate(() => DV.KeyImages.items().length)).toBe(1);
  const ref = await page.evaluate(() => DV.KeyImages.items()[0]);
  expect(ref.view).toMatchObject({ zoom: 1, pan: [0, 0], rotation: 90, invert: true });
  // Opened from the panel while the pane shows a grid: tile mode goes off, image 4 shows fitted.
  await openFindings(page);
  await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const render = c.renderCurrentSeriesImage.bind(c);
    window.__renders = [];
    c.renderCurrentSeriesImage = (...args) => { window.__renders.push(c.selectedSeriesImageIndex); return render(...args); };
  });
  await page.locator("#key-images-strip .kis-tile").first().click();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode.active)).toBe(false);
  await expect(page.locator(".viewport-pane.active .hud-subtitle")).toContainText("4/12");
  expect(await page.evaluate(() => { const s = DV.viewportGrid.activeController.viewerImageState; return [s.zoom, s.panX, s.panY, s.rotation]; })).toEqual([1, 0, 0, 90]);
  // The grid's first image is not drawn in 1x1 on the way (only the series selection's own first draw precedes the key
  // image's), and the toolbar is a stack's again: Save Image, hidden in tile mode, is back.
  const renders = await page.evaluate(() => window.__renders);
  expect(renders.length, JSON.stringify(renders)).toBeLessThanOrEqual(2);
  expect(renders.at(-1)).toBe(3);
  await expect(page.locator("#btn-save-image")).not.toHaveAttribute("data-kind-hidden", "1");
});

test("unmarking a tile with K does not draw a picture of it", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => {
    const t = DV.viewportGrid.activeController.tileMode;
    const real = t.cellThumbnail.bind(t);
    window.__thumbs = 0;
    t.cellThumbnail = (...args) => { window.__thumbs++; return real(...args); };
  });
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.mouse.move(box.x + rects[2].x + rects[2].w / 2, box.y + rects[2].y + rects[2].h / 2);
  await page.keyboard.press("k");
  await expect.poll(() => page.evaluate(() => DV.KeyImages.items().length)).toBe(1);
  await page.keyboard.press("k");
  await expect.poll(() => page.evaluate(() => DV.KeyImages.items().length)).toBe(0);
  expect(await page.evaluate(() => window.__thumbs)).toBe(1);
});

test("a double-click on a tile moves the linked panes to that image", async ({ page }) => {
  await openPhantomInTwoLinkedPanes(page);
  await page.evaluate(() => { DV.viewportGrid.setActiveIndex(1); DV.viewportGrid.controllers[1].setTileGrid("2x2"); });
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.mouse.dblclick(box.x + rects[3].x + 10, box.y + rects[3].y + 10);
  await expect(page.locator(".viewport-pane").nth(1).locator(".hud-subtitle")).toContainText("4/12");
  await expect(page.locator(".viewport-pane").nth(0).locator(".hud-subtitle")).toContainText("4/12");
});

test("a press on the gap between tiles places an open text annotation", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"));
  const rects = await cellRects(page);
  const box = await areaBox(page);
  await page.keyboard.press("t");
  await page.mouse.click(box.x + rects[0].x + 40, box.y + rects[0].y + 40);
  await page.keyboard.type("note");
  await page.mouse.click(box.x + rects[0].x + rects[0].w + 1, box.y + rects[0].y + rects[0].h / 2); // the 2 px gap
  await expect(page.locator(".viewer-measure-text-input")).toHaveCount(0);
  const rec = await lastRecord(page);
  expect(rec.text).toBe("note");
  expect(rec.sopUid).toBe(await imageSop(page, 0));
});

test("a linked scroll by stack fraction moves a tile grid's first image (panes without a shared frame)", async ({ page }) => {
  await openPhantomInTwoLinkedPanes(page);
  // No shared frame of reference: link by stack fraction (pane-link-controller.js's fallback).
  await page.evaluate(() => {
    DV.plgPanesComparable = () => ({ mode: "fraction", matrix: null });
    const c = DV.viewportGrid.controllers[1];
    const real = c.applyLinkedScrollFraction.bind(c);
    window.__fractions = 0;
    c.applyLinkedScrollFraction = (f) => { window.__fractions++; return real(f); };
  });
  await page.evaluate(() => DV.viewportGrid.controllers[1].setTileGrid("2x2"));
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
  const second = page.locator(".viewport-pane").nth(1).locator(".hud-subtitle");
  await page.keyboard.press("ArrowDown");
  await expect(second).toContainText("Images 2–5 / 12");
  await page.keyboard.press("End");
  await expect(second).toContainText("Images 9–12 / 12");
  await page.keyboard.press("Home");
  await expect(second).toContainText("Images 1–4 / 12");
  expect(await page.evaluate(() => window.__fractions)).toBe(3);
});

test("the measure panel's Delete all names the visible tiles in tile mode and the image in 1x1", async ({ page }) => {
  await openPhantom(page);
  await page.keyboard.press("m");
  await expect(page.locator("#measure-delete-all")).toHaveText("Delete all on this image");
  await expect(page.locator("#measure-list-label")).toHaveText("On this image");
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect(page.locator("#measure-delete-all")).toHaveText("Delete all in visible tiles");
  await expect(page.locator("#measure-list-label")).toHaveText("In visible tiles");
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x1"));
  await expect(page.locator("#measure-delete-all")).toHaveText("Delete all on this image");
  await expect(page.locator("#measure-list-label")).toHaveText("On this image");
});

test("an open text annotation closes, unplaced, when its tile scrolls out of the grid, and moves with a tile that stays", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  const rects = await cellRects(page);
  const box = await areaBox(page);
  const count = () => page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.store().list().filter((r) => r.type === "text").length);
  await page.keyboard.press("t");
  // Image 3 (cell 2, second row): it moves to cell 0 after one row, and the field goes with it.
  await page.mouse.click(box.x + rects[2].x + 40, box.y + rects[2].y + 40);
  await page.keyboard.type("stays");
  const input = page.locator(".viewer-measure-text-input");
  const top0 = await input.evaluate((el) => parseFloat(el.style.top));
  await page.mouse.move(box.x + rects[1].x + 30, box.y + rects[1].y + 30);
  await page.mouse.wheel(0, 120);
  await expect(page.locator(".viewport-pane.active .hud-subtitle")).toContainText("Images 3–6 / 12");
  await expect(input).toHaveCount(1);
  expect(Math.round(await input.evaluate((el) => parseFloat(el.style.top)))).toBe(Math.round(top0 - (rects[2].y - rects[0].y)));
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  // Image 3 again (now cell 0): one more row and it leaves the grid. The field closes and Enter adds nothing.
  await page.mouse.click(box.x + rects[0].x + 40, box.y + rects[0].y + 40);
  await page.keyboard.type("gone");
  await page.mouse.move(box.x + rects[1].x + 30, box.y + rects[1].y + 30);
  await page.mouse.wheel(0, 120);
  await expect(page.locator(".viewport-pane.active .hud-subtitle")).toContainText("Images 5–8 / 12");
  await expect(input).toHaveCount(0);
  await page.keyboard.press("Enter");
  expect(await count()).toBe(0);
});

test("a rendered tile keeps its image's own geometry when the render's bitmap has another shape", async ({ page }) => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-tile-geometry-"));
  try {
    for (const f of F.overlayCtStack(await F.loadWasm())) {
      fs.mkdirSync(path.join(dir, path.dirname(f.name)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.name), f.bytes);
    }
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await planesInPicture(page);
    await openFolder(page, dir);
    await expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    // The source's render comes back 64 x 128 (as a 64 px floor can make it): the image is still 64 x 64.
    await page.evaluate(() => {
      const source = DV.viewportGrid.activeController.source;
      const original = source.wsRequest.bind(source);
      source.wsRequest = (action, payload) => {
        if (action !== "studies.render") return original(action, payload);
        return Promise.resolve(original(action, payload)).then(async (r) => {
          const bitmap = await createImageBitmap(new Blob([r.dataBytes], { type: r.mimeType }));
          const canvas = new OffscreenCanvas(64, 128);
          canvas.getContext("2d").drawImage(bitmap, 0, 0, 64, 128);
          const blob = await canvas.convertToBlob({ type: "image/png" });
          return { ...r, mimeType: "image/png", dataBytes: new Uint8Array(await blob.arrayBuffer()) };
        });
      };
    });
    expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"))).toBe(true);
    await page.evaluate(() => DV.viewportGrid.activeController.tileMode._idleForTest());
    const sizes = await page.evaluate(() => {
      const t = DV.viewportGrid.activeController.tileMode;
      return [...t._ownKeys].map((k) => t.cache.get(k)).filter(Boolean).map((e) => [e.width, e.height]);
    });
    expect(sizes.length).toBe(2);
    sizes.forEach((s) => expect(s).toEqual([64, 64]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tiles drawn from the source's JPEG render are told from tiles of the stored values", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", /^(full|reduced)$/);
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-tile-quality-"));
  try {
    for (const f of F.overlayCtStack(await F.loadWasm())) {
      fs.mkdirSync(path.join(dir, path.dirname(f.name)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.name), f.bytes);
    }
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await planesInPicture(page);
    await openFolder(page, dir);
    await expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", "rendered", { timeout: 30000 });
    expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"))).toBe(true);
    await expect(page.locator(".viewport-pane.active .tile-labels .tile-label")).toHaveCount(2);
    await expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", "rendered");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a linked move to an image a grid of frames does not hold is left to the caller, and a frame in it is taken", async ({ page }) => {
  await openA1Series(page, 2); // the synthetic multi-frame MR: a grid of its frames
  expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"))).toBe(true);
  const r = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    return { other: c._applyLinkedTileFirst(1, 0), frame: c._applyLinkedTileFirst(0, 1), first: c.tileMode.first };
  });
  expect(r).toEqual({ other: false, frame: true, first: 1 });
});

test("frame and image steppers stop at a tile grid's last full page, and their Next buttons say so", async ({ page }) => {
  await openA1Series(page, 2); // the multi-frame MR
  expect(await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("1x2"))).toBe(true);
  const frames = await page.evaluate(() => DV.viewportGrid.activeController.getSelectedImageFrameCount());
  const step = () => page.evaluate(() => DV.viewportGrid.activeController.navigateSelectedImageFrames(1));
  for (let i = 0; i < frames - 2; i++) expect(await step()).toBe(true);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode.first)).toBe(frames - 2);
  await expect(page.locator("#btn-nav-frame-next")).toBeDisabled();
  expect(await step()).toBe(false);
  await expect(page.locator("#btn-nav-frame-prev")).toBeEnabled();
  // A grid of images (the 12-slice phantom, 2x2): Instance Next is off on the last page.
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await page.keyboard.press("End");
  await expect(page.locator(".viewport-pane.active .hud-subtitle")).toContainText("Images 9–12 / 12");
  await expect(page.locator("#btn-nav-instance-next")).toBeDisabled();
  await expect(page.locator("#btn-nav-instance-prev")).toBeEnabled();
});

test("a tile's key image keeps the grid's shared window, or no window when each tile shows its own default", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => DV.viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  // No shared window: the tile draws with its own default, so the reference names none (not the first tile's readout).
  expect(await page.evaluate(() => DV.viewportGrid.activeController.tileMode.window)).toBe(null);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.getTileCellReference(1).view.window)).toBe(null);
  await page.evaluate(() => DV.viewportGrid.activeController.updateWindowLevel(100, 50));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode.window)).toEqual({ center: 100, width: 50 });
  expect(await page.evaluate(() => DV.viewportGrid.activeController.getTileCellReference(1).view.window)).toEqual({ center: 100, width: 50 });
});
