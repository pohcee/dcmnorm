const { test, expect } = require("./fixtures");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openFolder } = require("./write-helpers");

// How a PDF is shown in a pane: how large it opens, and its zoom and pan (src/viewer/pdf-document.js).

const LETTER = { width: 612, height: 792, scan: { width: 85, height: 110 }, content: "BT /F1 40 Tf 60 700 Td (LETTER) Tj ET" };
const CARD = { width: 245, height: 154, scan: { width: 510, height: 321 }, content: "BT /F1 20 Tf 20 100 Td (CARD) Tj ET" };

let dir = null;
test.afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

async function openPdf(page, pages, { withImages = false } = {}) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-pdf-"));
  fs.writeFileSync(path.join(dir, "pdf.dcm"), F.secondPdf(wasm, "", F.pagesPdf(pages)).bytes);
  if (withImages) {
    F.makeViewerFixtures(wasm, { patient: "A" }).filter((f) => f.phantom).forEach((f, i) => fs.writeFileSync(path.join(dir, `ct${i}.dcm`), f.bytes));
  }
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
  if (withImages) await page.locator(".thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 7$/ }) }).click();
  await expect(page.locator(".viewer-pdf-page canvas").first()).toBeVisible({ timeout: 30000 });
}

const box = (page) => page.locator(".viewer-pdf").first();
const frames = (page) => page.locator(".viewer-pdf-page").evaluateAll((all) => all.map((f) => [f.offsetWidth, f.offsetHeight]));
const readout = (page) => page.locator(".hud-zoom").first();
const inner = (page) => box(page).evaluate((el) => ({ width: el.clientWidth - 16, height: el.clientHeight - 16 }));
const scroll = (page) => box(page).evaluate((el) => [el.scrollLeft, el.scrollTop]);
const middle = async (page) => {
  const b = await box(page).boundingBox();
  return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)];
};
// Where on the first page, as fractions, a point of the window is.
const onPage = (page, [x, y]) => page.locator(".viewer-pdf-page").first().evaluate((f, [px, py]) => {
  const r = f.getBoundingClientRect();
  return [(px - r.left) / r.width, (py - r.top) / r.height];
}, [x, y]);

test("a small scan opens at 125% of its real size, in the middle; each page is fitted by itself and keeps its proportions", async ({ page }) => {
  await openPdf(page, [CARD, LETTER, { ...LETTER, rotate: 90 }, { ...LETTER, width: 2550, height: 3300 }]);
  const { width } = await inner(page);
  expect(await frames(page)).toEqual([[408, 256], [1020, 1320], [width, Math.round((width * 612) / 792)], [width, Math.round((width * 3300) / 2550)]]);
  const [card, pane] = [await page.locator(".viewer-pdf-page").first().boundingBox(), await box(page).boundingBox()];
  expect(Math.abs(card.x + card.width / 2 - (pane.x + 8 + width / 2))).toBeLessThan(2);
  await expect(readout(page)).toHaveText("125%");
  await expect(page.locator(".btn-reset-view").first()).toBeHidden();
  expect(await box(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("the zoom panel: real size, whole page, the pane's width, the slider and back", async ({ page }) => {
  await openPdf(page, [LETTER, LETTER]);
  await page.locator("#btn-tool-zoom-toggle").click();
  const row = page.locator("#viewer-zoom-pdf-row");
  await expect(page.locator("#viewer-zoom-image-row")).toBeHidden();
  await row.getByRole("button", { name: "100%", exact: true }).click();
  expect((await frames(page))[0]).toEqual([816, 1056]);
  await expect(readout(page)).toHaveText("100%");
  await expect(row.getByRole("button", { name: "100%", exact: true })).toHaveClass(/active/);
  await row.getByRole("button", { name: "Fit page" }).click();
  const { width, height } = await inner(page);
  const whole = (await frames(page))[0];
  expect(whole[1]).toBeLessThanOrEqual(height);
  expect(whole[1]).toBeGreaterThan(height - 3);
  await row.getByRole("button", { name: "Fit width" }).click();
  expect((await frames(page))[0][0]).toBe(width);
  await page.locator("#viewer-zoom-range").fill("60");
  await expect(readout(page)).toHaveText("60%");
  // The canvas is drawn again at the new size.
  await expect.poll(() => page.locator(".viewer-pdf-page canvas").first().evaluate((c) => c.width)).toBe(Math.floor(816 * 0.6));
  await row.getByRole("button", { name: "Reset view" }).click();
  expect((await frames(page))[0]).toEqual([1020, 1320]);
});

test("Ctrl + wheel zooms about the pointer, the plain wheel scrolls, with the Zoom tool it zooms", async ({ page }) => {
  await openPdf(page, [LETTER, LETTER]);
  // Wider than the pane: one that isn't stays in its middle.
  await page.evaluate(() => DV.viewportGrid.controllers[0].setPdfZoom(2));
  const [x, y] = await middle(page);
  const at = [x + 150, y + 100];
  await page.mouse.move(...at);
  const before = await onPage(page, at);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await expect(readout(page)).toHaveText("298%");
  const after = await onPage(page, at);
  expect(Math.abs(after[0] - before[0])).toBeLessThan(0.002);
  expect(Math.abs(after[1] - before[1])).toBeLessThan(0.002);
  const [, top] = await scroll(page);
  await page.mouse.wheel(0, 120);
  await expect.poll(async () => (await scroll(page))[1]).toBe(top + 120);
  await expect(readout(page)).toHaveText("298%");
  await page.keyboard.press("z");
  await page.mouse.wheel(0, 100);
  await expect(readout(page)).toHaveText("244%");
  // The pane's own button goes back to how it opened.
  await page.locator(".btn-reset-view").first().click();
  await expect(readout(page)).toHaveText("125%");
  await expect(page.locator(".btn-reset-view").first()).toBeHidden();
});

test("the Pan tool drags a page that is larger than the pane, both ways", async ({ page }) => {
  await openPdf(page, [LETTER]);
  await page.evaluate(() => DV.viewportGrid.controllers[0].setPdfZoom(3));
  await page.keyboard.press("p");
  const from = await scroll(page);
  const [x, y] = await middle(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 90, y - 60, { steps: 4 });
  await page.mouse.up();
  expect(await scroll(page)).toEqual([from[0] + 90, from[1] + 60]);
});

test("two fingers zoom the page about their middle", async ({ page, context }) => {
  test.skip(!!process.env.DV_UITEST_WEBKIT, "the fingers are Chromium's own");
  await openPdf(page, [LETTER]);
  const cdp = await context.newCDPSession(page);
  const [x, y] = await middle(page);
  const before = await onPage(page, [x, y]);
  const fingers = (type, half) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: half == null ? [] : [{ x: x - half, y, id: 1 }, { x: x + half, y, id: 2 }] });
  await fingers("touchStart", 50);
  for (const half of [60, 70, 80, 90, 100]) await fingers("touchMove", half);
  await fingers("touchEnd");
  await expect(readout(page)).toHaveText("250%");
  const after = await onPage(page, [x, y]);
  expect(Math.abs(after[0] - before[0])).toBeLessThan(0.002);
  expect(Math.abs(after[1] - before[1])).toBeLessThan(0.002);
  expect(await page.evaluate(() => window.visualViewport.scale)).toBe(1);
});

test("two fingers that move sideways as they spread take the page along", async ({ page, context }) => {
  test.skip(!!process.env.DV_UITEST_WEBKIT, "the fingers are Chromium's own");
  await openPdf(page, [LETTER]);
  await page.evaluate(() => DV.viewportGrid.controllers[0].setPdfZoom("width"));
  const cdp = await context.newCDPSession(page);
  const [x, y] = await middle(page);
  const before = await onPage(page, [x, y]);
  const fingers = (type, at, half) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: half == null ? [] : [{ x: at - half, y, id: 1 }, { x: at + half, y, id: 2 }] });
  await fingers("touchStart", x, 50);
  await fingers("touchMove", x - 80, 100);
  const after = await onPage(page, [x - 80, y]);
  await fingers("touchEnd");
  expect(Math.abs(after[0] - before[0])).toBeLessThan(0.002);
  expect(Math.abs(after[1] - before[1])).toBeLessThan(0.002);
});

test("pages of very different sizes: the readout follows the page in the middle, the wheel's limits are those of the page under it", async ({ page }) => {
  await openPdf(page, [{ ...LETTER, width: 2550, height: 3300 }, CARD]);
  await page.evaluate(() => DV.viewportGrid.controllers[0].setPdfZoom("page"));
  const large = await readout(page).textContent();
  expect(parseInt(large, 10)).toBeLessThan(25);
  // The large page's end stays at the top of the pane, the card is in the middle.
  await box(page).evaluate((el) => { el.scrollTop = el.querySelector(".viewer-pdf-page").offsetHeight - 60; });
  await expect(readout(page)).not.toHaveText(large);
  const [width] = (await frames(page))[0];
  const pane = await box(page).boundingBox();
  await page.mouse.move(pane.x + pane.width / 2, pane.y + 30);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, 100);
  await page.keyboard.up("Control");
  await expect.poll(async () => (await frames(page))[1][0]).toBeLessThan(100); // the card has the large page's zoom now
  expect((await frames(page))[0][0]).toBeLessThanOrEqual(width);
});

test("a pane that gets higher without scrolling says the page in its new middle", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 560 });
  await openPdf(page, [CARD, CARD, CARD, CARD]);
  const read = page.getByText(/Page \d of 4/).first();
  await expect(read).toContainText("Page 1 of 4");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(read).toContainText("Page 2 of 4");
  expect((await scroll(page))[1]).toBe(0);
});

test("the zoom panel fits the page that was gone to, and its Reset view takes a turn back too", async ({ page }) => {
  await openPdf(page, [CARD, CARD, CARD, LETTER, CARD]);
  await page.keyboard.press("Home");
  await page.keyboard.press("PageDown"); // near the top: the pane's middle is on a later page
  await expect(subtitle(page)).toHaveText("PDF · Page 2 of 5");
  await page.locator("#btn-tool-zoom-toggle").click();
  const row = page.locator("#viewer-zoom-pdf-row");
  await row.getByRole("button", { name: "Fit page" }).click();
  await expect(subtitle(page)).toHaveText("PDF · Page 2 of 5");
  const pane = await box(page).boundingBox();
  const fitted = await page.locator(".viewer-pdf-page").nth(1).boundingBox();
  expect(fitted.y).toBeGreaterThanOrEqual(pane.y);
  expect(fitted.y + fitted.height).toBeLessThanOrEqual(pane.y + pane.height);
  await page.evaluate(() => DV.viewportGrid.controllers[0]._pdfView.setRotation(90));
  await row.getByRole("button", { name: "Reset view" }).click();
  expect((await frames(page))[0]).toEqual([408, 256]);
});

test("a pane that changes size fits its PDF again, and keeps a zoom the reader chose", async ({ page }) => {
  await openPdf(page, [LETTER]);
  await page.setViewportSize({ width: 900, height: 700 });
  await expect.poll(async () => (await frames(page))[0][0]).toBe((await inner(page)).width);
  await page.evaluate(() => DV.viewportGrid.controllers[0].setPdfZoom(1));
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(async () => (await inner(page)).width).toBeGreaterThan(1000);
  expect((await frames(page))[0]).toEqual([816, 1056]);
});

test("the pane's menu has a PDF's tools and none of an image's; an image has its own again", async ({ page }) => {
  await openPdf(page, [CARD], { withImages: true });
  await box(page).click({ button: "right", position: { x: 300, y: 400 } });
  const menu = page.locator(".vp-ctx-menu").first();
  await expect(menu).toBeVisible();
  for (const there of ["Pan", "Transform", "Reset view", "Metadata"]) await expect(menu.getByText(there, { exact: true })).toBeVisible();
  for (const gone of ["Window/Level", "Auto window/level", "Save image", "Mark key image", "Fusion & colour"]) await expect(menu.getByText(gone, { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await readout(page).click();
  await page.getByText("200% of real size").click();
  await expect(readout(page)).toHaveText("200%");
  await page.locator(".thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 6$/ }) }).click();
  await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await expect(page.locator("#btn-tool-window-group")).toBeVisible();
  await page.locator("#btn-tool-zoom-toggle").click();
  await expect(page.locator("#viewer-zoom-image-row")).toBeVisible();
  await expect(page.locator("#viewer-zoom-pdf-row")).toBeHidden();
});

const subtitle = (page) => page.locator(".hud-subtitle").first();

test("pages: the steppers, Page Up/Down, Home/End, the arrows scroll, and the corner says which page is read", async ({ page }) => {
  // Three cards fit in the pane together: a step still goes to the next one.
  await openPdf(page, [LETTER, LETTER, CARD, CARD, CARD]);
  await expect(subtitle(page)).toHaveText("PDF · Page 1 of 5");
  const [prev, next] = [page.locator("#btn-nav-frame-prev"), page.locator("#btn-nav-frame-next")];
  await expect(prev).toBeDisabled();
  await expect(next).toHaveAttribute("title", "Next page (Page Down)");
  await next.click();
  await expect(subtitle(page)).toHaveText("PDF · Page 2 of 5");
  expect(await page.locator(".viewer-pdf-page").nth(1).evaluate((f) => f.offsetTop - f.parentElement.scrollTop)).toBe(8);
  for (const n of [3, 4, 5]) {
    await page.keyboard.press("PageDown");
    await expect(subtitle(page)).toHaveText(`PDF · Page ${n} of 5`);
  }
  await expect(next).toBeDisabled();
  await page.keyboard.press("PageDown"); // no other document
  await expect(subtitle(page)).toHaveText("PDF · Page 5 of 5");
  await page.keyboard.press("PageUp");
  await expect(subtitle(page)).toHaveText("PDF · Page 4 of 5");
  await page.keyboard.press("Home");
  await expect(subtitle(page)).toHaveText("PDF · Page 1 of 5");
  await page.keyboard.press("ArrowDown");
  expect((await scroll(page))[1]).toBe(60);
  await page.keyboard.press("ArrowUp");
  expect((await scroll(page))[1]).toBe(0);
  // Scrolled by hand.
  await box(page).evaluate((el) => { el.scrollTop = 1300; });
  await expect(subtitle(page)).toHaveText("PDF · Page 2 of 5");
  await page.keyboard.press("End");
  await expect(subtitle(page)).toHaveText("PDF · Page 5 of 5");
});

test("Transform turns the pages without flips, the read page stays, and Reset turns them back", async ({ page }) => {
  await openPdf(page, [LETTER, CARD, LETTER], { withImages: true });
  await page.keyboard.press("PageDown");
  await page.locator("#btn-transform-select > .dropdown-toggle").click();
  await expect(page.locator("#btn-transform-flip-h")).toBeHidden();
  await expect(page.locator("#btn-transform-flip-v")).toBeHidden();
  await page.locator("#btn-transform-rotate-cw").click();
  const { width } = await inner(page);
  await expect.poll(async () => (await frames(page)).slice(0, 2)).toEqual([[width, Math.round((width * 612) / 792)], [256, 407]]);
  await expect(subtitle(page)).toHaveText("PDF · Page 2 of 3");
  // Drawn turned: the canvas has the frame's proportions.
  await expect.poll(() => page.locator(".viewer-pdf-page").nth(1).evaluate((f) => { const c = f.querySelector("canvas"); return c ? [c.width, c.height] : null; })).toEqual([256, 407]);
  await page.locator(".btn-reset-view").first().click();
  await expect.poll(async () => (await frames(page))[1]).toEqual([408, 256]);
  await page.locator(".thumb-item", { has: page.locator(".thumb-title", { hasText: /^Series 6$/ }) }).click();
  await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await expect(page.locator("#btn-nav-frame-next")).toHaveAttribute("title", "Next frame");
  await page.locator("#btn-transform-select > .dropdown-toggle").click();
  await expect(page.locator("#btn-transform-flip-h")).toBeVisible();
});
