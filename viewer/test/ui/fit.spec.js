const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// The viewer takes the size of its element, not of the window: here an element of 1000 x 600 whose corner is at (300,
// 80) of a window of 1440 x 900, on a page that is longer than the window and scrolled by 100.

const BOX = { left: 300, top: 80, width: 1000, height: 600 };

async function boxPage(page) {
  await hostPage(page, {
    head: '<link rel="stylesheet" href="box.css">',
    body: '<div id="host-bar">A bar of the host</div><div id="viewer"></div>',
    assets: {
      "box.css":
        "html, body { height: auto; background: #fff; } body { height: 2000px; position: relative; } " +
        "#host-bar { color: #fff; height: 60px; } " + // white on white: no pixel outside the element has another colour
        "#viewer { position: absolute; left: 300px; top: 180px; width: 1000px; height: 600px; }",
    },
  });
  await page.evaluate(() => window.scrollTo(0, 100));
}

// The viewer draws nothing outside its element: how many pixels there are not white, and where.
async function expectInside(page, what) {
  const png = (await page.screenshot({ animations: "disabled" })).toString("base64");
  const outside = await page.evaluate(
    async ({ data, box }) => {
      const bitmap = await createImageBitmap(
        new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: "image/png" }),
      );
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const { data: px } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      const found = { pixels: 0 };
      for (let i = 0; i < px.length; i += 4) {
        const x = (i / 4) % bitmap.width;
        const y = Math.floor(i / 4 / bitmap.width);
        if (x >= box.left && x < box.left + box.width && y >= box.top && y < box.top + box.height) continue;
        if (px[i] < 255 || px[i + 1] < 255 || px[i + 2] < 255) {
          found.first = found.first || [x, y];
          found.last = [x, y];
          found.pixels++;
        }
      }
      return found;
    },
    { data: png, box: BOX },
  );
  expect({ what, ...outside }).toEqual({ what, pixels: 0 });
}

// All of an element is in the viewer's: not cut at its edge either.
async function expectWhole(page, selector, box = BOX) {
  const el = page.locator(`#viewer ${selector}`).last();
  await expect(el).toBeVisible();
  await expect
    .poll(
      async () => {
        const r = await el.boundingBox();
        return r &&
          r.x >= box.left &&
          r.y >= box.top &&
          r.x + r.width <= box.left + box.width &&
          r.y + r.height <= box.top + box.height
          ? "inside"
          : JSON.stringify(r);
      },
      { message: selector },
    )
    .toBe("inside");
}

test("the open screen stays in its element", async ({ page }) => {
  await boxPage(page);
  await page.evaluate(() => window.__host.mount({ provider: null }).catch(() => null));
  await expectWhole(page, "#local-start");
  await expectWhole(page, ".viewer-statusbar");
  await expectInside(page, "open screen");
});

test("bars, panels, menus and dialogs stay in the viewer's element", async ({ page }) => {
  test.setTimeout(120000);
  await boxPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  const viewer = await page.locator("#viewer > .dv-viewer").boundingBox();
  expect(viewer).toEqual({ x: BOX.left, y: BOX.top, width: BOX.width, height: BOX.height });
  for (const part of [".navbar", "#patient-info-bar", ".viewer-shell", ".viewport-pane", ".viewer-statusbar"])
    await expectWhole(page, part);
  await expectInside(page, "a study");

  // The menu of a pane, in its lower right corner, with the longest of its submenus.
  const pane = await page.locator("#viewer .viewport-pane").first().boundingBox();
  await page.mouse.click(pane.x + pane.width - 30, pane.y + pane.height - 60, { button: "right" });
  await expectWhole(page, ".vp-ctx-menu");
  const rows = page.locator("#viewer .vp-ctx-menu:not(.vp-ctx-submenu) [aria-haspopup]");
  for (let i = 0; i < (await rows.count()); i++) {
    await rows.nth(i).hover();
    await expectWhole(page, ".vp-ctx-submenu");
  }
  await expectInside(page, "a pane's menu");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator("#viewer .vp-ctx-menu")).toHaveCount(0);

  // The toolbar's menus and panels.
  for (const [button, opened] of [
    ["#btn-layout-select .dropdown-toggle", "#layout-select-menu"],
    ["#btn-protocol-select .dropdown-toggle", "#protocol-select-menu"],
    ["#btn-tool-measure-toggle", "#viewer-tool-settings"],
    ["#btn-tool-window-toggle", "#viewer-tool-settings"],
    ["#btn-toolbar-more", "#toolbar-more-panel"],
    ["#btn-info-select .dropdown-toggle", "#btn-info-select .dropdown-menu"],
  ]) {
    const control = page.locator(`#viewer ${button}`).first();
    if (!(await control.isVisible())) await page.locator("#viewer #btn-toolbar-more").click();
    await control.click();
    await expectWhole(page, opened);
    await expectInside(page, opened);
    await page.keyboard.press("Escape");
    await page.mouse.click(pane.x + 200, pane.y + 5);
  }

  // The menu of a thumbnail, at the lower edge of what is seen of it.
  await page.evaluate(() => {
    document.querySelector("#viewer .viewer-card-series").style.paddingTop = "330px";
  });
  await page.locator("#viewer .thumb-item").first().click({ button: "right" });
  await expectWhole(page, ".kis-menu");
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    document.querySelector("#viewer .viewer-card-series").style.paddingTop = "";
  });

  // Dialogs: a long one and a wide one. The viewer's, with what is behind it, covers the element only.
  await page.evaluate(() =>
    globalThis.DVHangingDialogs.openManage({ store: globalThis.DVHangingProtocols.createStore() }),
  );
  await expectWhole(page, ".modal.in .modal-dialog");
  await expectInside(page, "a dialog");
  await page.evaluate(() => globalThis.DV.$("#viewer .modal.in, .modal.in").modal("hide"));
  await expect(page.locator("#viewer .modal-backdrop")).toHaveCount(0);
  await page.evaluate(() => globalThis.DV.$("#instance-metadata-modal").modal("show"));
  await expectWhole(page, "#instance-metadata-modal .modal-dialog");
  expect((await page.locator("#viewer #instance-metadata-modal .modal-dialog").boundingBox()).width).toBeCloseTo(
    920,
    0,
  ); // 92%
  await expectInside(page, "the metadata");
});

test("the panes, the toolbar and a dialog follow the element when only it changes size", async ({ page }) => {
  await boxPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  const size = () =>
    page.evaluate(() => {
      const of = (selector) => {
        const r = document.querySelector(`#viewer ${selector}`).getBoundingClientRect();
        return { right: Math.round(r.right), bottom: Math.round(r.bottom) };
      };
      const canvas = document.querySelector("#viewer .viewport-pane canvas.viewer-gpu-canvas");
      return {
        pane: of(".viewport-pane"),
        bar: of("#patient-info-bar"),
        status: of(".viewer-statusbar"),
        wrapped: document.querySelector("#viewer #patient-info-bar").hasAttribute("data-tb-wrap"),
        canvas: canvas && [canvas.width, canvas.height],
      };
    });
  const before = await size();
  expect(before.status).toEqual({ right: 1300, bottom: 680 });
  expect(before.wrapped).toBe(false);
  await page.evaluate(() =>
    Object.assign(document.getElementById("viewer").style, { width: "640px", height: "500px" }),
  );
  await expect.poll(async () => (await size()).status).toEqual({ right: 940, bottom: 580 });
  await expect.poll(async () => (await size()).wrapped).toBe(true);
  const after = await size();
  expect(after.bar.right).toBe(940);
  expect(after.pane.right).toBeLessThanOrEqual(940);
  expect(after.pane.bottom).toBeLessThanOrEqual(550);
  expect(before.pane.bottom - after.pane.bottom).toBeGreaterThan(50);
  // As a window of that width: one column, the dialog at most 92% wide.
  await page.evaluate(() => globalThis.DV.$("#instance-metadata-modal").modal("show"));
  await expect
    .poll(async () => (await page.locator("#viewer #instance-metadata-modal .modal-dialog").boundingBox())?.width)
    .toBeCloseTo(588.8, 0);
});

test("a part that is a share of the window's height is that share of the whole element's", async ({ page }) => {
  await hostPage(page); // #viewer is as large as the window: 1440 x 900
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  await page.evaluate(() => globalThis.DV.$("#instance-metadata-modal").modal("show"));
  await expect(page.locator("#instance-metadata-json")).toHaveCSS("max-height", "612px"); // 68vh
  await page.evaluate(() => globalThis.DV.$("#instance-metadata-modal").modal("hide"));
  await page.setViewportSize({ width: 820, height: 700 });
  await expect
    .poll(async () => (await page.locator("#viewer .viewer-card-series").boundingBox()).height)
    .toBeCloseTo(245, 0); // 35vh
  // The images end where the status bar begins.
  const shell = await page.locator("#viewer .viewer-shell").boundingBox();
  expect([shell.y, shell.y + shell.height]).toEqual([70, 670]);
});

test("the pointer is where it is drawn", async ({ page }) => {
  await boxPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  const area = await page.locator("#viewer .viewport-pane .viewport-area").first().boundingBox();
  const at = { x: Math.round(area.x + area.width / 2), y: Math.round(area.y + area.height / 2) };
  // The value under the pointer, beside it (viewer.css .viewport-probe-value: 14 right, 22 up).
  await page.mouse.move(at.x - 5, at.y);
  await page.mouse.move(at.x, at.y);
  const probe = page.locator("#viewer .viewport-probe-value").first();
  await expect(probe).toBeVisible();
  expect(await probe.boundingBox()).toMatchObject({ x: at.x + 14, y: at.y - 22 });
  // The menu, with its corner at the pointer.
  await page.mouse.click(area.x + 20, area.y + 15, { button: "right" });
  expect(await page.locator("#viewer .vp-ctx-menu").boundingBox()).toMatchObject({ x: area.x + 20 });
  await page.keyboard.press("Escape");
  // A length, from where it was pressed to where it was let go.
  await page.locator("#viewer #btn-tool-measure").click();
  await page.mouse.move(at.x - 40, at.y - 30);
  await page.mouse.down();
  await page.mouse.move(at.x, at.y, { steps: 4 });
  await page.mouse.move(at.x + 50, at.y + 20, { steps: 4 });
  await page.mouse.up();
  const line = page.locator("#viewer svg.viewer-measurements .measure-length polyline.measure-line").first();
  await expect(line).toBeVisible();
  const ends = await line.evaluate((el) => {
    const m = el.getScreenCTM();
    return [...el.points].map((p) => p.matrixTransform(m)).map((p) => [Math.round(p.x), Math.round(p.y)]);
  });
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  expect(near(ends[0], [at.x - 40, at.y - 30])).toBeLessThan(3);
  expect(near(ends[1], [at.x + 50, at.y + 20])).toBeLessThan(3);
});

test("the viewer scrolls its own lists, never the host's page", async ({ page }) => {
  await boxPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  await page.evaluate(() => {
    window.scrollTo(0, 420); // the upper part of the viewer is out of the window
    document.querySelector("#viewer .thumb-item").style.marginBottom = "500px";
  });
  await page
    .locator("#viewer .viewport-pane")
    .first()
    .click({ button: "middle", position: { x: 300, y: 300 } });
  await page.evaluate(() => globalThis.DV.viewportGrid.activeController.navigateSeries(-1));
  await expect
    .poll(() =>
      page.evaluate(() => {
        const item = document.querySelectorAll("#viewer .thumb-item")[1].getBoundingClientRect();
        return item.bottom <= document.querySelector("#viewer > .dv-viewer").getBoundingClientRect().bottom;
      }),
    )
    .toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(420);
  await page.evaluate(() => globalThis.DVFindingsPanel?.showMeasurements?.());
  expect(await page.evaluate(() => window.scrollY)).toBe(420);
});
