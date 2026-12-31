const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openKind, openFiles, repoFile } = require("./write-helpers");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");
const { openRow } = require("./list-helpers");

// A double-click on a pane makes it fill its window and another one restores the layout, whatever the pane shows
// (ViewportGrid._createController); what a double-click means to a tool or a control stays (isPaneDoubleClickIgnored).

const area = (page, n = 0) => page.locator(".viewport-pane .viewport-area").nth(n);
const seen = (page) => page.locator(".viewport-pane").evaluateAll((all) => all.map((el) => el.getClientRects().length > 0));
const selected = (page) => page.evaluate(() => String(window.getSelection()).trim());

// Twice on `target` (pane `n`'s area unless given), at `position` of it.
async function expandsAndRestores(page, { n = 0, target = area(page, n), position } = {}) {
  const before = await seen(page);
  expect(before.filter(Boolean).length).toBeGreaterThan(1);
  await target.dblclick({ position });
  await expect.poll(() => seen(page)).toEqual(before.map((_, i) => i === n));
  await target.dblclick({ position });
  await expect.poll(() => seen(page)).toEqual(before);
  expect(await selected(page)).toBe("");
}

async function staysAsItIs(page, target, position) {
  const before = await seen(page);
  await target.dblclick({ position });
  await page.waitForTimeout(150);
  expect(await seen(page)).toEqual(before);
}

for (const kind of ["stack", "mpr", "3d", "document", "slide"]) {
  test(`a double-click expands and restores a pane: ${kind}`, async ({ page }) => {
    test.setTimeout(120000);
    await openKind(page, kind, { panes: 2 });
    await expandsAndRestores(page);
  });
}

test("a double-click on a tile shows it in 1x1, and then it is the pane's", async ({ page }) => {
  test.setTimeout(120000);
  await openKind(page, "tiles", { panes: 2 });
  const position = { x: 60, y: 120 };
  await staysAsItIs(page, area(page), position);
  await expect.poll(() => page.evaluate(() => DV.ViewportKinds.viewportKindOf(DV.viewportGrid.controllers[0]))).toBe("stack");
  await expandsAndRestores(page, { position });
});

test("a double-click expands and restores a pane: video, and an empty one beside it", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [repoFile(path.join("video/h264", "h264_cabac.dcm"))]);
  await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await page.evaluate(() => DV.viewportGrid.setLayout("1x2"));
  await expandsAndRestores(page);
  await expect(page.locator(".viewport-pane").nth(1).locator(".viewer-placeholder")).toBeVisible();
  await expandsAndRestores(page, { n: 1 });
});

// The study of the storage tests with a report, a PDF, a key object and a presentation state.
async function openObjects(page, options = {}) {
  await storagePage(page);
  if (options.screens) await addStation(page, { screens: options.screens });
  await page.evaluate(async (stationed) => {
    const s = window.__s;
    const report = s.report(1, "FIRST WORDS ".repeat(400));
    s.extra = [report, s.pdf(1, "PDF WORDS"), s.keyObject(1, "KEY WORDS", [s.made.stack[2]]), s.presentation(1, 60, [s.made.stack[1]])];
    for (const [i, name] of ["A REPORT", "A PDF"].entries()) s.extra[i].header["0008103E"] = { vr: "LO", Value: [name] };
    s.study.list(s.extra, {});
    await s.arrive([...s.made.objects, ...s.extra].map((o) => o.sop));
    await s.open(stationed ? { station: window.__station.host } : {});
    DV.viewportGrid.setLayout("1x2");
    DV.viewportGrid.setActiveIndex(0);
  }, !!options.screens);
  await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}
const words = (page, n = 0) => page.locator(".viewport-pane").nth(n).locator(".sr-node-value").first();

test("a double-click expands and restores a pane: a report, on its text and beside it", async ({ page }) => {
  await openObjects(page);
  await openRow(page, "A REPORT");
  await expect(words(page)).toBeVisible();
  await expandsAndRestores(page, { target: words(page), position: { x: 60, y: 30 } });
  await expandsAndRestores(page, { target: page.locator(".viewer-sr").first(), position: { x: 5, y: 5 } });
});

test("a report's text can still be selected: by dragging, and by a double-click in a layout of one pane", async ({ page }) => {
  await openObjects(page);
  await openRow(page, "A REPORT");
  const box = await words(page).boundingBox();
  await page.mouse.move(box.x + 5, box.y + 25);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 25, { steps: 5 });
  await page.mouse.up();
  expect(await selected(page)).toMatch(/WORDS|FIRST/);
  expect(await seen(page)).toEqual([true, true]);
  await page.evaluate(() => DV.viewportGrid.setLayout("1x1"));
  await words(page).dblclick({ position: { x: 60, y: 30 } });
  expect(await selected(page)).toMatch(/^(FIRST|WORDS)$/);
});

for (const kind of ["key-images", "presentation-state"]) {
  test(`a double-click expands and restores a pane: what a ${kind === "key-images" ? "key object" : "presentation state"} shows`, async ({ page }) => {
    await openObjects(page);
    await openRow(page, { kind });
    await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./);
    await expandsAndRestores(page);
  });
}

test("a double-click expands and restores a pane: a message instead of the content", async ({ page }) => {
  await openObjects(page);
  await openRow(page, "A REPORT");
  await expect(words(page)).toBeVisible();
  await page.evaluate(() => window.__s.study.remove(window.__s.extra[0].sop));
  const note = page.locator(".viewport-pane").first().locator(".viewer-not-here");
  await expect(note).toBeVisible();
  await expandsAndRestores(page);
});

test("a tool that draws keeps its double-clicks on an image, and not on a document beside it", async ({ page }) => {
  await openObjects(page);
  for (const tool of ["measure-length", "segment-brush"]) {
    await page.evaluate((mode) => DV.viewportGrid.controllers.forEach((c) => c.setViewerToolMode(mode)), tool);
    await staysAsItIs(page, area(page, 1));
    await page.keyboard.press("Escape");
    for (const name of ["A REPORT", "A PDF"]) {
      await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
      await openRow(page, name);
      await expect(page.locator(".viewport-pane").first().locator(name === "A REPORT" ? ".sr-node-value" : ".viewer-pdf-page canvas").first()).toBeVisible();
      await page.evaluate((mode) => DV.viewportGrid.controllers[0].setViewerToolMode(mode), tool); // the one the reader has for the images
      await expandsAndRestores(page);
    }
  }
});

test("a double-click expands and restores a report's pane on another screen, and only there", async ({ page, context }) => {
  test.setTimeout(60000);
  await openObjects(page, { screens: ["2"] });
  const screen = await surfacePage(context, "2");
  await expect(screen.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 }); // what it opens with
  await page.evaluate(async () => {
    const grid = DV.viewportGrid;
    const id = [...grid.surfaces.keys()].find((one) => one !== "main");
    grid.setSurfaceLayout(id, "1x2");
    const pane = grid.surfaceControllers(id)[0];
    const uid = window.__s.made.studyUid;
    const at = DV.studyStore.getEntry(uid).seriesList.findIndex((one) => DV.getSeriesSrInstances(one).length > 0);
    await grid.activateSeriesInPane(grid.controllers.indexOf(pane), uid, at);
  });
  await expect(words(screen)).toBeVisible({ timeout: 30000 });
  await expandsAndRestores(screen, { target: words(screen), position: { x: 60, y: 30 } });
  await words(screen).dblclick({ position: { x: 60, y: 30 } });
  await expect.poll(() => seen(screen)).toEqual([true, false]);
  expect(await seen(page)).toEqual([true, true]);
});

test.describe("with a finger", () => {
  test.use({ hasTouch: true });

  for (const name of ["A REPORT", "A PDF"]) {
    test(`a double tap expands and restores a pane: ${name === "A REPORT" ? "a report" : "a PDF"}`, async ({ page }) => {
      await openObjects(page);
      await openRow(page, name);
      await expect(page.locator(".viewport-pane").first().locator(name === "A REPORT" ? ".sr-node-value" : ".viewer-pdf-page canvas").first()).toBeVisible();
      const box = await area(page).boundingBox();
      const tap = () => page.touchscreen.tap(box.x + 80, box.y + 120);
      await tap();
      await page.waitForTimeout(500);
      expect(await seen(page)).toEqual([true, true]);
      for (const want of [[true, false], [true, true]]) {
        await tap();
        await tap();
        await page.waitForTimeout(500);
        expect(await seen(page)).toEqual(want); // once: not also by a dblclick of the browser's
      }
      expect(await selected(page)).toBe("");
    });
  }
});

// The picture is never stretched to the pane's new shape: what the pane holds is drawn at the new size in the frame that
// shows that size. An observer made after the pane's own sees each change of size after the pane did, before it is painted.
async function watchSizes(page) {
  await page.evaluate(() => {
    const el = DV.viewportGrid.controllers[0].$root.find(".viewport-area")[0];
    window.__picture = () => {
      const canvas = [...el.querySelectorAll(".viewer-gpu-canvas, .viewer-tile-canvas")].find((one) => one.getClientRects().length > 0 && getComputedStyle(one).visibility !== "hidden");
      const copy = document.createElement("canvas");
      [copy.width, copy.height] = [canvas.width, canvas.height];
      const ctx = copy.getContext("2d");
      ctx.drawImage(canvas, 0, 0);
      const lit = ctx.getImageData(0, 0, copy.width, copy.height).data.some((value, i) => i % 4 < 3 && value > 60);
      return { pane: `${el.clientWidth}x${el.clientHeight}`, canvas: `${canvas.width}x${canvas.height}`, lit, transform: canvas.style.transform, url: copy.toDataURL() };
    };
    window.__sizes = [];
    new ResizeObserver(() => el.clientWidth && window.__sizes.push(window.__picture())).observe(el);
  });
  await expect.poll(() => page.evaluate(() => window.__sizes.length)).toBe(1); // the observer tells of the size it starts with
}

// `same`: the first picture at the new size is the one that stays (a slide's gets sharper tiles).
async function isDrawnAtOnce(page, resize, { same = true } = {}) {
  await page.evaluate(() => { window.__sizes = []; });
  await resize();
  await expect.poll(() => page.evaluate(() => window.__sizes.length)).toBeGreaterThan(0);
  await page.waitForFunction(() => !DV.viewportGrid.controllers[0]._resizeTimer);
  await page.waitForTimeout(300);
  const { sizes, last } = await page.evaluate(() => ({ sizes: window.__sizes, last: window.__picture() }));
  for (const one of sizes) {
    expect(one.canvas).toBe(one.pane);
    expect(one.lit).toBe(true);
  }
  const first = sizes[sizes.length - 1];
  expect(first.pane).toBe(last.pane);
  expect(first.transform).toBe(last.transform);
  if (same) expect(first.url === last.url).toBe(true);
}

for (const kind of ["stack", "volume", "tiles", "mpr", "3d", "slide"]) {
  test(`the picture is drawn at the pane's new size at once: ${kind}`, async ({ page }) => {
    test.setTimeout(120000);
    await openKind(page, kind === "volume" ? "tiles" : kind, { panes: 2 });
    if (kind === "volume") {
      await page.evaluate(() => DV.viewportGrid.controllers[0].setTileGrid("1x1"));
      await expect.poll(() => page.evaluate(() => {
        const c = DV.viewportGrid.controllers[0];
        return c.mprController.isResidentVolumeFor(c.selectedSeries);
      }), { timeout: 30000 }).toBe(true);
    }
    if (kind === "stack") await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0]._currentDisplayMode), { timeout: 30000 }).toBe("client");
    await page.waitForTimeout(500);
    await watchSizes(page);
    // A double-click on a tile is the tile's.
    const resize = kind === "tiles"
      ? () => page.evaluate(() => DV.viewportGrid.toggleMaximize(DV.viewportGrid.controllers[0]))
      : () => area(page).dblclick({ position: { x: 60, y: 200 } });
    for (let i = 0; i < 2; i += 1) await isDrawnAtOnce(page, resize, { same: kind !== "slide" });
  });
}

for (const size of ["fit", "group"]) {
  test(`a display rule follows the pane's new size at once: ${size}`, async ({ page }) => {
    test.setTimeout(120000);
    await openKind(page, "stack", { panes: 2 });
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers.map((c) => c._currentDisplayMode)), { timeout: 30000 }).toEqual(["client", "client"]);
    await page.evaluate((how) => DV.viewportGrid.controllers.forEach((c) => c.applyDisplayRule({ align: "left", size: how })), size);
    await page.waitForTimeout(500);
    await watchSizes(page);
    for (let i = 0; i < 2; i += 1) await isDrawnAtOnce(page, () => area(page).dblclick({ position: { x: 60, y: 200 } }));
  });
}
