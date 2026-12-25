const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder } = require("./write-helpers");

// Two slides in step (docs/viewer.md "Whole slide images", "Two slides in step"): two synthetic slides of one study with
// different pixel spacings (0.25 um and 0.5 um) side by side, and a CT of the same study in a third pane. With Link on,
// panning and zooming one slide moves the other to the same place in micrometres and the same size; Alt moves one alone
// and the pair keeps the new offset; Reset slide alignment (the link chip's menu and the pane menu) matches them again.
// The CT neither drives nor follows a slide.

const TEST_DIR = path.resolve(__dirname, "..");
let tmp;
let dir;

test.beforeAll(async () => {
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-slide-link-"));
  dir = path.join(tmp, "slides");
  const files = [
    ...F.syntheticSlide(wasm, { columns: 4096, rows: 3072, tile: 256, levels: [1, 4, 16], pixelSpacingMm: 0.00025, series: 1 }).map((f) => ({ ...f, name: `he/${f.name}` })),
    ...F.syntheticSlide(wasm, { columns: 2048, rows: 1536, tile: 256, levels: [1, 4], pixelSpacingMm: 0.0005, series: 2 }).map((f) => ({ ...f, name: `ihc/${f.name}` })),
    ...F.slideStudyCt(wasm, { series: 9 }),
  ];
  for (const f of files) {
    const out = path.join(dir, f.name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.bytes);
  }
});

test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const thumb = (page, n) => page.locator(".thumb-item", { has: page.locator(".thumb-title", { hasText: new RegExp(`^Series ${n}$`) }) });
const pane = (page, i) => page.locator(".viewport-pane").nth(i);
const slideActiveIn = (page, i) => page.evaluate((k) => {
  const c = DV.viewportGrid.controllers[k];
  return !!(c && c.slideViewport && c.slideViewport.active);
}, i);
const cameraOf = (page, i) => page.evaluate((k) => DV.viewportGrid.controllers[k].slideViewport.camera, i);
// The centre of a pane's slide in micrometres, and its CSS px per micrometre (spacing: um per base pixel).
const placeOf = async (page, i, spacingUm) => {
  const c = await cameraOf(page, i);
  return { x: c.centerX * spacingUm, y: c.centerY * spacingUm, perUm: c.scale / spacingUm, rotation: c.rotation };
};
const HE = 0.25;
const IHC = 0.5;

// The H&E (Series 1) in pane 0, the IHC (Series 2) in pane 1, the CT (Series 9) in pane 2; Link on, pane 0 active.
async function openThree(page) {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
  await expect(thumb(page, 9)).toBeVisible({ timeout: 30000 });
  await page.evaluate(() => { DV.viewportGrid.setLayout("1x3"); DV.viewportGrid.setActiveIndex(0); });
  await thumb(page, 1).click();
  await expect.poll(() => slideActiveIn(page, 0), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(1));
  await thumb(page, 2).click();
  await expect.poll(() => slideActiveIn(page, 1), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(2));
  await thumb(page, 9).click();
  await expect(pane(page, 2)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await page.evaluate(() => { DV.viewportGrid.setLinkEnabled(true); DV.viewportGrid.setActiveIndex(0); });
  expect(await page.evaluate(() => DV.viewportGrid.controllers.map((c) => DV.viewportGrid.paneLink.groupOf(c)))).toEqual(["A", "A", "A"]);
}

async function drag(page, i, dx, dy) {
  const box = await pane(page, i).locator(".viewport-area").boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let s = 1; s <= 5; s++) await page.mouse.move(x + (dx * s) / 5, y + (dy * s) / 5);
  await page.mouse.up();
}

async function wheel(page, i, deltaY, times = 3) {
  const box = await pane(page, i).locator(".viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 3, box.y + box.height / 3);
  for (let n = 0; n < times; n++) await page.mouse.wheel(0, deltaY);
}

const expectInStep = async (page, offset = { x: 0, y: 0 }) => {
  await expect.poll(async () => {
    const a = await placeOf(page, 0, HE);
    const b = await placeOf(page, 1, IHC);
    return Math.abs(b.x - a.x - offset.x) < 0.5 && Math.abs(b.y - a.y - offset.y) < 0.5 && Math.abs(b.perUm / a.perUm - 1) < 1e-6;
  }).toBe(true);
};

test("panning and zooming one slide moves the other to the same place in micrometres and the same size; the CT stays", async ({ page }) => {
  await openThree(page);
  const ct = () => page.evaluate(() => ({ ...DV.viewportGrid.controllers[2].viewerImageState, image: DV.viewportGrid.controllers[2].selectedSeriesImageIndex }));
  const ctBefore = await ct();
  await drag(page, 0, 120, -60);
  await expectInStep(page);
  await wheel(page, 0, -200);
  await expectInStep(page);
  // The other way round: the IHC drives the H&E.
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(1));
  await drag(page, 1, -80, 40);
  await wheel(page, 1, 150, 2);
  await expectInStep(page);
  // A turn follows.
  await page.evaluate(() => DV.viewportGrid.controllers[0].rotateViewerImage(90));
  await expect.poll(async () => (await cameraOf(page, 1)).rotation).toBeCloseTo(Math.PI / 2, 6);
  // The follower asked for the tiles of its new view.
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[1].slideViewport._idleForTest().then(() => DV.viewportGrid.controllers[1].slideViewport.isDrawn)), { timeout: 30000 }).toBe(true);
  // Nothing reached the CT, and a scroll of the CT moves no slide.
  expect(await ct()).toEqual(ctBefore);
  const he = await cameraOf(page, 0);
  await page.evaluate(() => { DV.viewportGrid.setActiveIndex(2); DV.viewportGrid.controllers[2].navigateInstance(1); });
  await page.evaluate(() => DV.viewportGrid.controllers[2].updateWindowLevel(40, 400));
  expect(await cameraOf(page, 0)).toEqual(he);
  // The CT draws no reference line of a slide, and a slide's chip counts the other slide only.
  await expect(pane(page, 0).locator(".hud-link")).toHaveAttribute("title", /1 other pane/);
  await expect(pane(page, 2).locator(".hud-link")).toHaveAttribute("title", /no other pane in this group/);
});

test("Alt moves one slide alone, the pair keeps that offset, and Reset slide alignment matches them again", async ({ page }) => {
  await openThree(page);
  await drag(page, 0, 50, 50);
  await expectInStep(page);
  const ihcBefore = await cameraOf(page, 1);
  // Alt+drag: the H&E alone.
  await page.keyboard.down("Alt");
  await drag(page, 0, 100, 0);
  await page.keyboard.up("Alt");
  expect(await cameraOf(page, 1)).toEqual(ihcBefore);
  const a = await placeOf(page, 0, HE);
  const b = await placeOf(page, 1, IHC);
  const offset = { x: b.x - a.x, y: b.y - a.y };
  expect(Math.abs(offset.x)).toBeGreaterThan(1);
  // The cue: the link chip says so, on both slides.
  await expect(pane(page, 0).locator(".hud-link")).toHaveText("A · offset");
  await expect(pane(page, 1).locator(".hud-link")).toHaveText("A · offset");
  // Moving on together keeps the offset.
  await drag(page, 0, -40, 30);
  await expectInStep(page, offset);
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(1));
  await drag(page, 1, 30, 30);
  await expectInStep(page, offset);
  // Reset slide alignment from the chip's menu (the HUD line).
  await pane(page, 0).locator(".hud-link").click();
  const menu = page.locator(".vp-ctx-menu").first();
  await expect(menu).toBeVisible();
  await menu.locator(".vp-ctx-item", { hasText: "Reset slide alignment" }).click();
  await expectInStep(page);
  await expect(pane(page, 0).locator(".hud-link")).toHaveText("A");
  // The pane menu has it too, in its Link group submenu (disabled now: nothing to reset).
  await pane(page, 0).locator(".viewport-area").click({ button: "right" });
  await page.locator(".vp-ctx-menu .vp-ctx-item", { hasText: "Link group" }).first().hover();
  const item = page.locator(".vp-ctx-menu .vp-ctx-item", { hasText: "Reset slide alignment" });
  await expect(item).toBeVisible();
  await expect(item).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  // Offset again, then reset from the pane menu.
  await page.keyboard.down("Alt");
  await wheel(page, 1, -200, 2);
  await page.keyboard.up("Alt");
  await expect(pane(page, 1).locator(".hud-link")).toHaveText("A · offset");
  await pane(page, 1).locator(".viewport-area").click({ button: "right" });
  await page.locator(".vp-ctx-menu .vp-ctx-item", { hasText: "Link group" }).first().hover();
  await page.locator(".vp-ctx-menu .vp-ctx-item", { hasText: "Reset slide alignment" }).click();
  await expectInStep(page);
  await expect(pane(page, 1).locator(".hud-link")).toHaveText("A");
});

test("the Link control shows on a slide, L moves a slide out of the group, and then it moves alone", async ({ page }) => {
  await openThree(page);
  await expect(page.locator("#btn-link-select")).toBeVisible();
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(1));
  await pane(page, 1).locator(".viewport-area").click();
  await page.keyboard.press("l");
  expect(await page.evaluate(() => DV.viewportGrid.paneLink.groupOf(DV.viewportGrid.controllers[1]))).toBe("B");
  await expect(pane(page, 1).locator(".hud-link")).toHaveText("B");
  const ihc = await cameraOf(page, 1);
  await drag(page, 0, 80, 80);
  expect(await cameraOf(page, 1)).toEqual(ihc);
  // Zoom/pan linking off for a pane: the same.
  await page.evaluate(() => DV.viewportGrid.setPaneLinkGroup(DV.viewportGrid.controllers[1], "A"));
  await page.evaluate(() => DV.viewportGrid.paneLink.setPaneAspect(DV.viewportGrid.controllers[1], "linkZoomPan", false));
  await drag(page, 0, -80, 0);
  expect(await cameraOf(page, 1)).toEqual(ihc);
});
