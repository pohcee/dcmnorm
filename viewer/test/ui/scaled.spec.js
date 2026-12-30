const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");
const { openKind, openPhantomInTwoLinkedPanes } = require("./write-helpers");

// The viewer in an element that the page draws larger or smaller than it is laid out, by CSS zoom or a transform: what
// is drawn for the pointer is at the pointer, and a drag moves things as far as the pointer went.

const SCALES = [
  { name: "zoom 1.25", style: { zoom: "1.25" }, x: 1.25, y: 1.25 },
  { name: "transform scale(0.8)", style: { transform: "scale(0.8)" }, x: 0.8, y: 0.8 },
  { name: "transform scale(1.2, 0.9)", style: { transform: "scale(1.2, 0.9)" }, x: 1.2, y: 0.9 },
];
const BOX = {
  position: "absolute",
  left: "40px",
  top: "30px",
  width: "1040px",
  height: "640px",
  transformOrigin: "0 0",
};

// Gives the viewer's element, and so the open viewer, that size and scale.
async function scale(page, style) {
  await page.evaluate((s) => Object.assign(globalThis.DV.root.parentElement.style, s), { ...BOX, ...style });
  await page.waitForTimeout(700); // the panes draw again for a new size a moment after it (scheduleViewportRender)
}

const areaOf = (page) => page.locator(".dv-viewer .viewport-pane.active .viewport-area").boundingBox();
const middleOf = (box) => ({ x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) });
async function drag(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 3 });
  await page.mouse.up();
}
const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
// Where the last length's ends are seen, in px of the window.
const endsOf = (page) =>
  page
    .locator(".dv-viewer .viewport-pane.active svg.viewer-measurements .measure-length")
    .last()
    .locator("polyline.measure-line")
    .first()
    .evaluate((el) => {
      const m = el.getScreenCTM();
      return [...el.points].map((p) => p.matrixTransform(m)).map(({ x, y }) => ({ x, y }));
    });
async function expectLength(page, from, to) {
  await drag(page, from, to);
  const ends = await endsOf(page);
  expect({ what: "start", off: far(ends[0], from) }).toEqual({ what: "start", off: expect.closeTo(0, 0) });
  expect({ what: "end", off: far(ends[1], to) }).toEqual({ what: "end", off: expect.closeTo(0, 0) });
}
const tool = (page, id) => page.evaluate((s) => globalThis.DV.root.querySelector(s).click(), id);

for (const { name, style, x: sx, y: sy } of SCALES) {
  test(`${name}: a value, a menu, a length, a text and a pan are where the pointer is`, async ({ page }) => {
    test.setTimeout(90000);
    await hostPage(page);
    await page.evaluate(() => window.__host.open());
    await expectImage(page);
    await scale(page, style);
    const area = await areaOf(page);
    const at = middleOf(area);

    // The value beside the pointer (viewer.css .viewport-probe-value: 14 right, 22 up).
    await page.mouse.move(at.x - 5, at.y);
    await page.mouse.move(at.x, at.y);
    const probe = page.locator(".dv-viewer .viewport-probe-value").first();
    await expect(probe).toBeVisible();
    const shown = await probe.boundingBox();
    expect(shown.x).toBeCloseTo(at.x + 14 * sx, 0);
    expect(shown.y).toBeCloseTo(at.y - 22 * sy, 0);

    // The menu's corner, and a submenu beside its row.
    await page.mouse.click(area.x + 60, area.y + 15, { button: "right" });
    const menu = page.locator(".dv-viewer .vp-ctx-menu").first();
    const menuBox = await menu.boundingBox();
    expect(menuBox.x).toBeCloseTo(area.x + 60, 0);
    const row = menu.locator("[aria-haspopup]").first();
    await row.hover();
    const sub = page.locator(".dv-viewer .vp-ctx-submenu");
    await expect(sub).toBeVisible();
    const rowBox = await row.boundingBox();
    expect((await sub.boundingBox()).x).toBeCloseTo(rowBox.x + rowBox.width, 0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    // In the lower right corner it is whole, in the viewer.
    await page.mouse.click(area.x + area.width - 8, area.y + area.height - 8, { button: "right" });
    const root = await page.locator(".dv-viewer").boundingBox();
    const low = await menu.boundingBox();
    expect(low.x + low.width).toBeLessThanOrEqual(root.x + root.width);
    expect(low.y + low.height).toBeLessThanOrEqual(root.y + root.height);
    await page.keyboard.press("Escape");

    // A length, then its end dragged elsewhere.
    await tool(page, "#btn-tool-measure");
    const from = { x: at.x - 90, y: at.y - 60 };
    await expectLength(page, from, { x: at.x + 70, y: at.y + 40 });
    await drag(page, { x: at.x + 70, y: at.y + 40 }, { x: at.x + 20, y: at.y + 90 });
    const moved = await endsOf(page);
    expect(far(moved[0], from)).toBeLessThan(1);
    expect(far(moved[1], { x: at.x + 20, y: at.y + 90 })).toBeLessThan(1.5);

    // A text's field.
    await page.keyboard.press("t");
    const note = { x: at.x + 100, y: at.y - 100 };
    await page.mouse.click(note.x, note.y);
    const field = page.locator(".dv-viewer .viewer-measure-text-input");
    await expect(field).toBeVisible();
    const fieldAt = await field.evaluate((el) => {
      const r = el.offsetParent.getBoundingClientRect();
      const k = { x: r.width / el.offsetParent.offsetWidth, y: r.height / el.offsetParent.offsetHeight };
      return { x: r.left + parseFloat(el.style.left) * k.x, y: r.top + parseFloat(el.style.top) * k.y };
    });
    expect(far(fieldAt, note)).toBeLessThan(1.5);
    await page.keyboard.press("Escape");

    // The image goes as far as the pointer.
    await tool(page, "#btn-tool-pan");
    const centre = () =>
      page.evaluate(() => {
        const r = [...globalThis.DV.root.querySelectorAll(".viewport-pane.active .viewer-gpu-canvas")]
          .find((el) => el.getClientRects().length)
          .getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
    const before = await centre();
    await drag(page, at, { x: at.x + 60, y: at.y - 40 });
    await expect.poll(async () => far(await centre(), { x: before.x + 60, y: before.y - 40 })).toBeLessThan(1);
  });
}

for (const { name, style, x: sx, y: sy } of SCALES.slice(0, 2)) {
  test(`${name}: a tile is the one under the pointer, also for a length`, async ({ page }) => {
    test.setTimeout(90000);
    await openKind(page, "tiles");
    await scale(page, style);
    const area = await areaOf(page);
    const cells = await page.evaluate(
      ([x, y]) => {
        const { tileMode } = globalThis.DV.viewportGrid.activeController;
        return [0.3, 0.45, 0.55, 0.7].map((k) => tileMode.cellAtClient(x[0] + x[1] * k, y[0] + y[1] * k));
      },
      [[area.x, area.width], [area.y, area.height]],
    );
    expect(cells).toEqual([0, 0, 3, 3]);
    await tool(page, "#btn-tool-measure");
    const at = { x: Math.round(area.x + area.width * 0.75), y: Math.round(area.y + area.height * 0.75) };
    await expectLength(page, { x: at.x - 40, y: at.y - 30 }, { x: at.x + 40, y: at.y + 20 });
  });

  test(`${name}: MPR and 3D follow the pointer`, async ({ page }) => {
    test.setTimeout(180000);
    await openKind(page, "mpr");
    await scale(page, style);
    const at = middleOf(await areaOf(page));
    await tool(page, "#btn-tool-measure");
    await expectLength(page, { x: at.x - 60, y: at.y - 30 }, { x: at.x + 50, y: at.y + 40 });
    // A turn and a 3D pan: by the px of the viewer that the pointer went.
    const moves = await page.evaluate(() => {
      const c = globalThis.DV.viewportGrid.activeController;
      const seen = (window.__moves = { mpr: [0, 0], cube: [0, 0], pan: [0, 0] });
      const add = (to, x, y) => {
        to[0] += x;
        to[1] += y;
      };
      const { handleDragMove, panVolume } = c.mprController;
      c.mprController.handleDragMove = function (x, y) {
        add(seen.mpr, x, y);
        return handleDragMove.call(this, x, y);
      };
      c.mprController.panVolume = function (x, y) {
        add(seen.pan, x, y);
        return panVolume.call(this, x, y);
      };
      return seen;
    });
    expect(moves.mpr).toEqual([0, 0]);
    await page.evaluate(() => globalThis.DV.viewportGrid.activeController.setViewerToolMode("mpr-rotate"));
    await drag(page, at, { x: at.x + 50, y: at.y + 20 });
    expect((await page.evaluate(() => window.__moves.mpr)).map(Math.round)).toEqual([50 / sx, 20 / sy].map(Math.round));
    // The orientation cube turns it too.
    await page.evaluate(() => window.__moves.mpr.fill(0));
    const cube = middleOf(await page.locator(".viewport-pane.active .viewport-orientation-cube").boundingBox());
    await drag(page, cube, { x: cube.x + 50, y: cube.y + 20 });
    expect((await page.evaluate(() => window.__moves.mpr)).map(Math.round)).toEqual([50 / sx, 20 / sy].map(Math.round));
    await page.evaluate(() => globalThis.DV.viewportGrid.activeController.toggleVolumeRendering());
    await expect(page.locator(".viewport-hud .hud-subtitle").first()).toHaveText(/^3D · /, { timeout: 90000 });
    await expect(page.locator(".viewer-mpr-building").first()).toBeHidden({ timeout: 90000 });
    await page.evaluate(() => globalThis.DV.viewportGrid.activeController.setViewerToolMode("pan"));
    await drag(page, at, { x: at.x + 50, y: at.y + 20 });
    expect((await page.evaluate(() => window.__moves.pan)).map(Math.round)).toEqual([50 / sx, 20 / sy].map(Math.round));
  });

  test(`${name}: a slide zooms about the pointer and pans with it`, async ({ page }) => {
    test.setTimeout(90000);
    await openKind(page, "slide");
    await scale(page, style);
    const area = await areaOf(page);
    const at = { x: Math.round(area.x + area.width * 0.6), y: Math.round(area.y + area.height * 0.55) };
    await tool(page, "#btn-tool-measure");
    await expectLength(page, { x: at.x - 60, y: at.y - 30 }, { x: at.x + 50, y: at.y + 40 });
    const [start] = await endsOf(page);
    // The length's start stays under the pointer while the wheel zooms, and goes with it when it is dragged.
    await page.mouse.move(start.x, start.y);
    await page.mouse.wheel(0, -200);
    await expect.poll(async () => far((await endsOf(page))[0], start)).toBeLessThan(1);
    const longer = await endsOf(page);
    expect(far(longer[0], longer[1])).toBeGreaterThan(Math.hypot(110, 70) + 10);
    await tool(page, "#btn-tool-pan");
    await drag(page, at, { x: at.x + 60, y: at.y - 40 });
    await expect.poll(async () => far((await endsOf(page))[0], { x: start.x + 60, y: start.y - 40 })).toBeLessThan(1);
  });

  test(`${name}: the histogram's value, More tools, and the point linked panes are centred on`, async ({ page }) => {
    test.setTimeout(120000);
    await openPhantomInTwoLinkedPanes(page);
    await scale(page, style);
    // A pane's centre after it is panned to a point of the patient: that point.
    const off = await page.evaluate(async () => {
      const { DV } = globalThis;
      const c = DV.viewportGrid.activeController;
      const centre = () => {
        const r = DV.root.querySelector(".viewport-pane.active .viewport-area").getBoundingClientRect();
        return [r.left + r.width / 2, r.top + r.height / 2];
      };
      const [x, y] = centre();
      const point = DV.plgScreenPointToPatient(c, x + 60, y - 40);
      Object.assign(c.viewerImageState, DV.plgComputeRecenterPan(c, point));
      c.applyViewerImageState();
      await new Promise((done) => setTimeout(done, 200)); // the image moves there (viewer.css .viewer-image)
      const now = DV.plgScreenPointToPatient(c, x, y);
      return Math.hypot(...now.map((v, i) => v - point[i]));
    });
    expect(off).toBeLessThan(0.1);

    await page.evaluate(() => globalThis.DV.root.querySelector("#btn-tool-histogram").click());
    const canvas = page.locator("#histogram-modal canvas");
    await expect(canvas).toBeVisible();
    await page.waitForTimeout(400); // the dialog's own move into place
    const chart = await canvas.boundingBox();
    const tip = page.locator("#histogram-tooltip");
    await expect
      .poll(async () => {
        await page.mouse.move(chart.x + chart.width / 2 - 3, chart.y + chart.height / 2);
        await page.mouse.move(chart.x + chart.width / 2, chart.y + chart.height / 2);
        return tip.isVisible();
      })
      .toBe(true);
    const placed = await tip.evaluate((el) => {
      const r = el.offsetParent.getBoundingClientRect();
      const k = { x: r.width / el.offsetParent.offsetWidth, y: r.height / el.offsetParent.offsetHeight };
      return { x: r.left + parseFloat(el.style.left) * k.x, y: r.top + parseFloat(el.style.top) * k.y };
    });
    expect(far(placed, { x: chart.x + chart.width / 2, y: chart.y + chart.height / 2 })).toBeLessThan(1.5);
    await page.evaluate(() => globalThis.DV.$("#histogram-modal").modal("hide"));
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);

    // A thumbnail is scrolled to the top of its list.
    const apart = await page.evaluate(() => {
      const list = document.querySelector("#sidebar-pane-series .card-body");
      const item = document.querySelectorAll(".thumb-item")[1]; // there is enough below it
      globalThis.DV.reveal(item, { block: "start" });
      return item.getBoundingClientRect().top - list.getBoundingClientRect().top;
    });
    expect(Math.abs(apart)).toBeLessThan(1.5);

    // The panel of More tools opens under its button.
    await page.evaluate(() => Object.assign(globalThis.DV.root.parentElement.style, { width: "700px" }));
    const more = page.locator("#btn-toolbar-more");
    await expect(more).toBeVisible();
    await more.click();
    const panel = await page.locator("#toolbar-more-panel").boundingBox();
    const button = await page.locator("#toolbar-more").boundingBox();
    const bar = await page.locator("#patient-info-bar").boundingBox();
    expect(panel.x).toBeGreaterThanOrEqual(bar.x - 1);
    expect(panel.x + panel.width).toBeCloseTo(Math.max(button.x + button.width, bar.x + panel.width), -0.5);
  });

  test(`${name}: true size is that of the screen`, async ({ page }) => {
    await openKind(page, "stack");
    await scale(page, style);
    const mm = await page.evaluate(() => {
      const c = globalThis.DV.viewportGrid.activeController;
      c.getScreenCalibration = () => 0.25; // mm per CSS px of the window
      c.setTrueSize();
      return c.cssPxPerMm() * 0.25;
    });
    // 1 mm of the image is 4 px of the window: that many of the viewer's are drawn 4 px wide.
    expect(mm * sx).toBeCloseTo(1, 2);
  });
}

for (const [name, style] of [
  ["turned", { transform: "rotate(10deg)" }],
  ["turned by its rotate property", { rotate: "90deg" }],
  ["skewed", { transform: "skewX(8deg)" }],
  ["mirrored", { transform: "scaleX(-1)" }],
  ["tilted in perspective", { transform: "perspective(900px) rotateY(20deg)" }],
]) {
  test(`an element that is ${name} is refused`, async ({ page }) => {
    await hostPage(page);
    const said = await page.evaluate(
      async ([css, box]) => {
        const el = document.getElementById("viewer");
        Object.assign(el.style, box, css);
        return window.__host.mount().then(
          () => "mounted",
          (error) => `${error.code}: ${error.message}`,
        );
      },
      [style, BOX],
    );
    expect(said).toMatch(/^DV_UNSUPPORTED: .*(turned|skewed|mirrored)/);
    expect(await page.evaluate(() => document.getElementById("viewer").childElementCount)).toBe(0);
  });
}

test("an element turned while the viewer is open takes no press on an image, and says so", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  await scale(page, { transform: "rotate(0.5turn)", transformOrigin: "50% 50%" });
  await tool(page, "#btn-tool-measure");
  const at = middleOf(await areaOf(page));
  await drag(page, at, { x: at.x + 60, y: at.y + 30 });
  await expect(page.locator(".dv-viewer .viewer-turned")).toBeVisible();
  await expect(page.locator(".dv-viewer .measure-length")).toHaveCount(0);
  await scale(page, { transform: "none" });
  const area = middleOf(await areaOf(page));
  await expectLength(page, area, { x: area.x + 60, y: area.y + 30 });
  await expect(page.locator(".dv-viewer .viewer-turned")).toHaveCount(0);
});

// config.tools.mouse gives the middle and the right button a tool: their drags are the left one's.
test("the tools of the other buttons go as far as the pointer, and take no press on a turned image", async ({ page }) => {
  await hostPage(page);
  const config = { tools: { mouse: { middle: "pan", right: "window" } } };
  await page.evaluate((given) => window.__host.open({ config: given }), config);
  await expectImage(page);
  await scale(page, SCALES[0].style);
  const state = () =>
    page.evaluate(() => {
      const c = globalThis.DV.viewportGrid.activeController;
      return { pan: c.viewerImageState.panX, width: c.currentWindowWidth };
    });
  const press = async (button, dx) => {
    const at = middleOf(await areaOf(page));
    await page.mouse.move(at.x, at.y);
    await page.mouse.down({ button });
    await page.mouse.move(at.x + dx, at.y, { steps: 4 });
    await page.mouse.up({ button });
  };
  const start = await state();
  await press("middle", 50);
  const panned = await state();
  expect(panned.pan - start.pan).toBeCloseTo(50 / SCALES[0].x, 0);

  await scale(page, { zoom: "1", transform: "rotate(0.5turn)", transformOrigin: "50% 50%" });
  const before = await state();
  for (const button of ["middle", "right"]) {
    await press(button, 40);
    await expect(page.locator(".dv-viewer .viewer-turned"), button).toBeVisible();
    expect(await state(), button).toEqual(before);
  }
});
