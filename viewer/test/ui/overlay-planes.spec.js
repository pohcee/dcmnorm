const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, openFiles, opfsStudy, planesInPicture, startOnOpfs } = require("./write-helpers");

// The overlay planes of an image (groups 6000 to 601E) over it, and what turns each on and off (src/viewer/overlay-planes.js). The files are
// fixtures.mjs overlayVariations: every pixel of the images is black. test/overlay-planes.test.js has the reading.

let F, files;
test.beforeAll(async () => {
  F = await import("../fixtures.mjs");
  files = F.overlayVariations(await F.loadWasm());
});

const url = `${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`;
function write(testInfo, kinds) {
  const dir = testInfo.outputPath("planes");
  fs.mkdirSync(dir, { recursive: true });
  return kinds.flatMap((kind) => files[kind]).map(({ name, bytes }) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
  });
}
const isShown = (page) => expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
async function open(page, testInfo, kinds, { before = async () => {} } = {}) {
  const paths = write(testInfo, kinds);
  await page.goto(url);
  await before();
  await openFiles(page, paths);
  await isShown(page);
}
const showSeries = (page, kind) => page.evaluate(async (uid) => {
  const c = DV.viewportGrid.controllers[0];
  await c.loadStudySeries(c.studyEntry, c.studyEntry.seriesList.findIndex((s) => s.seriesInstanceUID === uid), { byReader: true });
}, `${F.STUDY_OVERLAY}.${F.OVERLAY_SERIES[kind]}`);

// The saved picture of a pane at the middle of places of its image ({ rows, cols }): "white", "black" or the grey.
const seen = (page, places, pane = 0) => page.evaluate(async ({ places: at, pane: n }) => {
  const c = DV.viewportGrid.controllers[n];
  const { canvas } = await c._composeViewportCanvas();
  const { projection } = c.measureOverlay.context();
  const area = c.$root.find(".viewport-area")[0] || document.querySelector(".viewport-area");
  const by = canvas.width / area.clientWidth;
  return at.map(({ rows, cols }) => {
    const [x, y] = projection.toScreen([(cols[0] + cols[1]) / 2, (rows[0] + rows[1]) / 2]);
    const [grey] = canvas.getContext("2d").getImageData(Math.floor(x * by), Math.floor(y * by), 1, 1).data;
    return grey > 250 ? "white" : grey < 5 ? "black" : grey;
  });
}, { places, pane });
const NOWHERE = { rows: [50, 60], cols: [4, 14] };
const icon = (page, pane = 0) => page.locator(".viewport-pane").nth(pane).locator('.hud-objects [data-object-kind="overlay-plane"]');
const items = (page) => page.locator(".vp-ctx-menu [role=menuitemcheckbox]");
async function menu(page, pane = 0) {
  await icon(page, pane).click();
  await expect(items(page).first()).toBeVisible();
}
async function pick(page, text, pane = 0) {
  await menu(page, pane);
  await page.locator(".vp-ctx-menu [role^=menuitem]", { hasText: text }).click();
}

test("several planes in data of their own: all are drawn, each has a switch, and a choice is for the series", async ({ page }, testInfo) => {
  await open(page, testInfo, ["separate"]);
  const { wide, tall } = F.PLANES;
  const at = [wide, tall, NOWHERE];
  await expect.poll(() => seen(page, at)).toEqual(["white", "white", "black"]);
  await expect(icon(page)).toHaveClass(/is-on/);
  await menu(page);
  await expect(items(page).filter({ hasText: "Scale" })).toHaveAttribute("aria-checked", "true");
  await expect(items(page).filter({ hasText: "Overlay 2" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");

  await pick(page, "Scale");
  await expect.poll(() => seen(page, at)).toEqual(["black", "white", "black"]);
  await expect(icon(page)).toHaveClass(/is-on/);
  await page.evaluate(() => { const c = DV.viewportGrid.controllers[0]; c.selectedSeriesImageIndex = 1; return c.renderCurrentSeriesImage(); });
  await expect.poll(() => seen(page, at)).toEqual(["black", "white", "black"]);
  await pick(page, "Overlay 2");
  await expect.poll(() => seen(page, at)).toEqual(["black", "black", "black"]);
  await expect(icon(page)).toBeVisible(); // it says that there are some
  await expect(icon(page)).not.toHaveClass(/is-on/);
  await pick(page, "Turn all on");
  await expect.poll(() => seen(page, at)).toEqual(["white", "white", "black"]);
});

for (const kind of ["embedded", "compressed"]) {
  test(`planes inside the pixels, ${kind === "embedded" ? "as they are" : "compressed with them"}: over the image, each with a switch, and not in its values`, async ({ page }, testInfo) => {
    await open(page, testInfo, [kind]);
    const { wide, tall } = F.PLANES;
    const at = [wide, tall, NOWHERE];
    await expect.poll(() => seen(page, at)).toEqual(["white", "white", "black"]);
    await pick(page, "Outline");
    await expect.poll(() => seen(page, at)).toEqual(["black", "white", "black"]);
    await pick(page, "Text");
    await expect.poll(() => seen(page, at)).toEqual(["black", "black", "black"]);
  });
}

test("a plane with frames follows the image's, and one image's plane is black where the pane is inverted", async ({ page }, testInfo) => {
  await open(page, testInfo, ["frames", "colour"]);
  const { wide, moving } = F.PLANES;
  await showSeries(page, "frames");
  const at = [0, 1, 2].map(moving);
  const toFrame = (k) => page.evaluate((n) => { const c = DV.viewportGrid.controllers[0]; c.selectedFrameIndex = n; return c.renderCurrentSeriesImage(); }, k);
  for (const [k, expected] of [[0, ["white", "black", "black"]], [2, ["black", "black", "white"]], [3, ["black", "black", "black"]], [1, ["black", "white", "black"]]]) {
    await toFrame(k);
    await expect.poll(() => seen(page, at), `frame ${k + 1}`).toEqual(expected);
    await expect(icon(page)).toHaveClass(/is-on/);
  }
  await showSeries(page, "colour");
  await expect.poll(() => seen(page, [wide, NOWHERE])).toEqual(["white", "black"]);
  await page.evaluate(() => DV.viewportGrid.activeController.toggleViewerImageInvert());
  await expect.poll(() => seen(page, [wide, NOWHERE])).toEqual(["black", "white"]);
});

test("one that says which area was active is off until the reader turns it on", async ({ page }, testInfo) => {
  await open(page, testInfo, ["area"]);
  await expect(icon(page)).toBeVisible();
  await expect(icon(page)).not.toHaveClass(/is-on/);
  expect(await seen(page, [NOWHERE])).toEqual(["black"]);
  await pick(page, "Overlay 1");
  await expect.poll(() => seen(page, [NOWHERE])).toEqual(["white"]);
});

test("off from the start: the reader's setting stays for the next visit, and the choice for a series goes before it", async ({ page }, testInfo) => {
  await open(page, testInfo, ["separate", "colour"]);
  const { wide } = F.PLANES;
  await showSeries(page, "separate");
  await expect.poll(() => seen(page, [wide])).toEqual(["white"]);
  await pick(page, "Overlays on from the start");
  await expect.poll(() => seen(page, [wide])).toEqual(["black"]);
  await pick(page, "Scale");
  await expect.poll(() => seen(page, [wide])).toEqual(["white"]);
  await showSeries(page, "colour");
  await expect(icon(page)).not.toHaveClass(/is-on/);

  await page.reload();
  await openFiles(page, write(testInfo, ["separate"]));
  await isShown(page);
  await expect(icon(page)).toBeVisible();
  await expect(icon(page)).not.toHaveClass(/is-on/);
  expect(await seen(page, [wide])).toEqual(["black"]);
});

test("in two panes and in tiles: every image has its own, and a choice counts in both panes", async ({ page }, testInfo) => {
  await open(page, testInfo, ["separate"]);
  const { wide, tall } = F.PLANES;
  await page.evaluate(async () => {
    const { studyEntry } = DV.viewportGrid.controllers[0];
    DV.viewportGrid.setLayout("1x2");
    for (const c of DV.viewportGrid.controllers) await c.loadStudySeries(studyEntry, 0, { byReader: true });
  });
  for (const pane of [0, 1]) await expect.poll(() => seen(page, [wide, tall], pane)).toEqual(["white", "white"]);
  await pick(page, "Scale", 1);
  for (const pane of [0, 1]) await expect.poll(() => seen(page, [wide, tall], pane)).toEqual(["black", "white"]);

  // Two tiles: a plane of each image in its cell.
  await page.evaluate(() => DV.viewportGrid.controllers[0].setTileGrid("1x2"));
  const cells = () => page.evaluate(async (place) => {
    const c = DV.viewportGrid.controllers[0];
    const { canvas } = await c._composeViewportCanvas();
    const by = canvas.width / c.$root.find(".viewport-area")[0].clientWidth;
    return c.measureOverlay._cellContexts(c.tileMode).filter(Boolean).slice(0, 2).map((ctx) => {
      const [x, y] = ctx.projection.toScreen([(place.cols[0] + place.cols[1]) / 2, (place.rows[0] + place.rows[1]) / 2]);
      return canvas.getContext("2d").getImageData(Math.floor(x * by), Math.floor(y * by), 1, 1).data[0];
    });
  }, tall);
  await expect.poll(cells).toEqual([255, 255]);
  await pick(page, "Overlay 2", 0);
  await expect.poll(cells).toEqual([0, 0]);
});

test("a study in a host's storage has them too, off with the host's config until the reader turns them on", async ({ page }, testInfo) => {
  const { wide, tall } = F.PLANES;
  const [file] = write(testInfo, ["embedded"]);
  await initPage(page);
  await page.goto(url);
  await opfsStudy(page, "planes", path.dirname(file));
  await startOnOpfs(page, "planes");
  await isShown(page);
  await expect.poll(() => seen(page, [wide, tall])).toEqual(["white", "white"]);
  await page.evaluate(() => window.__session.configure({ overlayPlanes: false }));
  await expect.poll(() => seen(page, [wide, tall])).toEqual(["black", "black"]);
  await expect(icon(page)).toBeVisible();
  await pick(page, "Outline");
  await expect.poll(() => seen(page, [wide, tall])).toEqual(["white", "black"]);
  await page.evaluate(() => window.__session.configure({ tools: { hide: ["overlay"] } }));
  await expect(icon(page)).toHaveCount(0);
});

test("a source that draws the first plane into the picture: the menu says so, and nothing is drawn over it", async ({ page }, testInfo) => {
  await open(page, testInfo, ["separate"], { before: () => planesInPicture(page) });
  await expect(icon(page)).toBeVisible();
  await icon(page).click();
  const text = page.locator(".vp-ctx-menu");
  await expect(text).toContainText("The server draws it into the picture");
  await expect(text).toContainText("The server doesn't give it");
  await expect(text).not.toContainText("Overlays on from the start");
  const [drawn, second] = await seen(page, [F.PLANES.wide, F.PLANES.tall]);
  expect(drawn).toBeGreaterThan(100); // half transparent, by the renderer
  expect(second).toBe("black");
});
