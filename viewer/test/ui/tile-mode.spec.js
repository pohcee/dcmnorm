const { test, expect } = require("./fixtures");
const { openPhantom, openKind } = require("./write-helpers");
// Tile mode (src/viewer/tile-mode.js, tile-grid.js) on the synthetic study A1's 12-slice CT phantom (Series 6).
// The page's global viewportGrid is the debug hook (no window.__dvGrid, see slide-viewer.spec.js).
const line = (page) => page.locator(".viewport-pane.active .hud-subtitle");
const tiles = (page, fn, arg) => page.evaluate(fn, arg);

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
  expect(await tiles(page, () => viewportGrid.activeController.selectedSeriesImageIndex)).toBe(4);
});

test("tile mode turns off when MPR is turned on, and is not offered on a slide", async ({ page }) => {
  await openPhantom(page);
  expect(await page.evaluate(() => viewportGrid.activeController.setTileGrid("2x2"))).toBe(true);
  await page.evaluate(() => viewportGrid.activeController.activateMpr("axial"));
  expect(await page.evaluate(() => viewportGrid.activeController.tileMode.active)).toBe(false);
  await openKind(page, "slide");
  expect(await page.evaluate(() => viewportGrid.activeController.setTileGrid("2x2"))).toBe(false);
  const menu = await page.evaluate(() => ViewportContextMenu.buildItems(ViewportContextMenu.readState({ grid: viewportGrid, controller: viewportGrid.activeController })));
  expect(menu.some((item) => item.id === "tiles")).toBe(false);
});

test("each cell draws its own image, labelled with its number, on the tile canvas; the stack canvas is hidden", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => viewportGrid.activeController.setTileGrid("3x3"));
  const pane = page.locator(".viewport-pane.active");
  await expect(pane.locator(".tile-labels .tile-label")).toHaveText(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  await expect(pane.locator(".viewer-tile-canvas")).toBeVisible();
  await expect(pane.locator(".viewer-gpu-canvas")).toBeHidden();
  // The tile canvas is never CSS-filtered (the layer inverts in its shader).
  expect(await pane.locator(".viewer-tile-canvas").evaluate((el) => getComputedStyle(el).filter)).toBe("none");
  await expect.poll(() => tiles(page, () => viewportGrid.activeController.tileMode._idleForTest().then(() => true)), { timeout: 30000 }).toBe(true);
  const centres = await tiles(page, () => {
    const t = viewportGrid.activeController.tileMode;
    return t._cellRectsForTest().map((r) => t._readPixelForTest([r.x + r.w / 2, r.y + r.h / 2]));
  });
  expect(centres).toHaveLength(9);
  for (const px of centres) expect(Math.max(...px)).toBeGreaterThan(0); // the phantom's rod, not the empty cell
  // invert is shared across the grid: every centre changes
  await page.evaluate(() => viewportGrid.activeController.toggleViewerImageInvert());
  const inverted = await tiles(page, () => {
    const t = viewportGrid.activeController.tileMode;
    return t._cellRectsForTest().map((r) => t._readPixelForTest([r.x + r.w / 2, r.y + r.h / 2]));
  });
  inverted.forEach((px, i) => expect(px[0]).toBe(255 - centres[i][0]));
  await expect(page.locator("#btn-tool-crosshair-group")).toBeHidden(); // the tiles kind's toolbar
  await expect(page.locator("#btn-tool-scroll")).toBeVisible();
});

test("turning tile mode off releases its textures and shows the first tile's image in 1x1", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => viewportGrid.activeController.setTileGrid("2x2"));
  await page.keyboard.press("PageDown");
  await expect(line(page)).toContainText("Images 5–8 / 12");
  await expect.poll(() => tiles(page, () => viewportGrid.activeController.tileMode._idleForTest().then(() => viewportGrid.activeController.tileMode._pinnedForTest())), { timeout: 30000 }).toBe(4);
  // the cells on screen are pinned; the first page's textures stay cached (not pinned) until evicted, and every one goes
  // when tile mode is off
  expect(await tiles(page, () => viewportGrid.activeController.tileMode._textureCountForTest())).toBeGreaterThanOrEqual(4);
  expect(await page.evaluate(() => viewportGrid.activeController.setTileGrid("1x1"))).toBe(true);
  expect(await tiles(page, () => viewportGrid.activeController.tileMode._textureCountForTest())).toBe(0);
  expect(await tiles(page, () => viewportGrid.activeController.tileMode._pinnedForTest())).toBe(0);
  expect(await tiles(page, () => viewportGrid.activeController.tileMode.active)).toBe(false);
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
    const c = viewportGrid.activeController;
    const third = getSeriesImageInstances(c.selectedSeries)[2].sopInstanceUID; // eslint-disable-line no-undef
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
  await page.evaluate(() => viewportGrid.activeController.setTileGrid("2x2"));
  const label = page.locator(".viewport-pane.active .tile-labels .tile-label").nth(2);
  await expect(label).toHaveClass(/tile-label-error/, { timeout: 30000 });
  await expect(page.locator("#status-text")).toContainText("Image 3 could not be shown");
  await expect.poll(() => tiles(page, () => viewportGrid.activeController.tileMode._idleForTest().then(() => true))).toBe(true);
  const px = await tiles(page, () => {
    const t = viewportGrid.activeController.tileMode;
    const r = t._cellRectsForTest()[2];
    return t._readPixelForTest([r.x + 4, r.y + 4]);
  });
  expect(px).toEqual([128, 0, 0]);
});

test("a W/L drag windows every cell, and scrolling the tiles never repaints the toolbar's kind", async ({ page }) => {
  await openPhantom(page);
  await page.evaluate(() => viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => tiles(page, () => viewportGrid.activeController.tileMode._idleForTest().then(() => viewportGrid.activeController.currentWindowWidth))).not.toBe(null);
  // A repaint that showed a control the tiles kind hides would make the kind observer hide it again on every image.
  await page.evaluate(() => {
    const c = viewportGrid.activeController;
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

  const before = await tiles(page, () => ({ c: viewportGrid.activeController.currentWindowCenter, w: viewportGrid.activeController.currentWindowWidth }));
  await page.keyboard.press("w");
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 4 });
  await page.mouse.up();
  const after = await tiles(page, () => viewportGrid.activeController.tileMode.window);
  expect(after).not.toBe(null);
  expect(after.width).toBeGreaterThan(before.w);
  expect(after.center).toBeLessThan(before.c);
  await expect(page.locator(".viewport-pane.active .hud-windowlevel")).toHaveText(`WL ${Math.round(after.center)} / WW ${Math.round(after.width)}`);
});

test("a colour map (fusion) turns tile mode off, and the pane menu then offers no Tiles", async ({ page }) => {
  await openPhantom(page);
  expect(await page.evaluate(() => viewportGrid.activeController.setTileGrid("3x3"))).toBe(true);
  const items = () => page.evaluate(() => ViewportContextMenu.buildItems(ViewportContextMenu.readState({ grid: viewportGrid, controller: viewportGrid.activeController })));
  const grids = (await items()).find((item) => item.id === "tiles").items;
  expect(grids.filter((g) => g.checked).map((g) => g.id)).toEqual(["tiles-3x3"]);
  await page.evaluate(() => PaneFusion.for(viewportGrid.activeController).setBaseColormap("jet"));
  expect(await page.evaluate(() => viewportGrid.activeController.tileMode.active)).toBe(false);
  expect((await items()).some((item) => item.id === "tiles")).toBe(false);
  expect(await page.evaluate(() => viewportGrid.activeController.setTileGrid("2x2"))).toBe(false);
});
