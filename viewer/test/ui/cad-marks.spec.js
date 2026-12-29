const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, opfsStudy, startOnOpfs } = require("./write-helpers");

// What a Mammography CAD SR marked, over the images that it is about (src/viewer/cad-marks.js). test/cad-marks.test.js says what
// is in test/cad-report.dcm.

async function open(page) {
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-cad-"));
  const studies = path.join(dir, "cad");
  fs.mkdirSync(studies);
  for (const f of F.gridStack(wasm, { modality: "MG" }).slice(0, 4)) fs.writeFileSync(path.join(studies, f.name), f.bytes);
  fs.copyFileSync(path.join(__dirname, "../cad-report.dcm"), path.join(studies, "cad.dcm"));
  await initPage(page);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, "cad", studies);
  fs.rmSync(dir, { recursive: true, force: true });
  await startOnOpfs(page, "cad");
  // Mammograms open in eight panes: one is enough here.
  await page.waitForFunction(() => DV.viewportGrid.controllers.some((c) => c.studyEntry));
  await page.evaluate(async () => {
    const { studyEntry } = DV.viewportGrid.controllers.find((c) => c.studyEntry);
    DV.viewportGrid.setLayout("1x1");
    const c = DV.viewportGrid.controllers[0];
    await c.loadStudySeries(studyEntry, studyEntry.seriesList.findIndex((s) => s.modality === "MG"), { byReader: true });
  });
}

const line = (page) => page.locator(".hud-cad").first();
const marks = (page) => page.locator(".viewer-cad-marks .measure-cad");
const toImage = (page, n) => page.evaluate((i) => { const c = DV.viewportGrid.controllers[0]; c.selectedSeriesImageIndex = i; return c.renderCurrentSeriesImage(); }, n - 1);
const icon = (page) => page.locator('.hud-objects [data-object-kind="cad"]').first();
// The marks are turned on and off by the icon over the image, the rest is in their own line's menu.
async function toggle(page) {
  await icon(page).click();
  await page.locator(".vp-ctx-menu [role=menuitemcheckbox]").first().click();
}
async function pick(page, text) {
  await line(page).click();
  await page.locator(".vp-ctx-menu [role^=menuitem]", { hasText: text }).click();
}

test("marks come when the reader turns them on, each at its place, and say where nothing was found", async ({ page }) => {
  await open(page);
  await expect(line(page)).toBeHidden();
  await expect(icon(page)).toBeVisible();
  await expect(icon(page)).not.toHaveClass(/is-on/);
  await expect(marks(page)).toHaveCount(0);

  await toggle(page);
  await expect(icon(page)).toHaveClass(/is-on/);
  await expect(line(page)).toHaveText("CAD: 2 marks · 1 optional mark hidden");
  await expect(marks(page)).toHaveCount(4); // with the two calcifications of the cluster
  await expect(page.locator(".viewer-cad-marks")).toContainText("Mammographic breast mass · 84%");
  await expect(page.locator(".viewer-cad-marks")).toContainText("Calcification Cluster · 61.5%");

  // The mass is from 2 to 6 of 16 columns, wherever the picture is.
  const isInPlace = () => page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    const box = document.querySelector(".viewer-cad-marks .measure-cad .measure-line").getBoundingClientRect();
    const area = document.querySelector(".viewport-area").getBoundingClientRect();
    const { projection } = c.measureOverlay.context();
    const [a, b] = [projection.toScreen([2, 2]), projection.toScreen([6, 6])];
    return Math.max(Math.abs(box.left - area.left - a[0]), Math.abs(box.top - area.top - a[1]), Math.abs(box.right - area.left - b[0]), Math.abs(box.bottom - area.top - b[1])) < 3;
  });
  expect(await isInPlace()).toBe(true);
  await page.evaluate(() => { const c = DV.viewportGrid.controllers[0]; c.viewerImageState.zoom = 1.7; c.viewerImageState.panX = 40; c.applyViewerImageState(); });
  expect(await isInPlace()).toBe(true);

  await pick(page, "Optional marks too");
  await expect(line(page)).toHaveText("CAD: 3 marks");
  await expect(marks(page)).toHaveCount(5);

  await toImage(page, 2);
  await expect(line(page)).toHaveText("CAD: nothing marked");
  await expect(marks(page)).toHaveCount(0);
  await toImage(page, 3);
  await expect(line(page)).toHaveText("CAD: nothing marked · failed: Calcification Cluster");
  await toImage(page, 4);
  await expect(line(page)).toHaveText("CAD: this image wasn't analyzed");

  await toImage(page, 1);
  await pick(page, "Show CAD marks");
  await expect(line(page)).toBeHidden();
  await expect(icon(page)).not.toHaveClass(/is-on/);
  await expect(marks(page)).toHaveCount(0);
});

test("a tile has its own image's marks, and a saved picture has those that are on", async ({ page }) => {
  await open(page);
  const colours = () => page.evaluate(async () => {
    const blob = await DV.viewportGrid.controllers[0].composeViewportImageBlob();
    const bitmap = await createImageBitmap(blob);
    const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    g.drawImage(bitmap, 0, 0);
    const { data } = g.getImageData(0, 0, bitmap.width, bitmap.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 120 && data[i + 1] > 180 && data[i + 2] > 180) n++;
    return n;
  });
  expect(await colours()).toBe(0);
  await toggle(page);
  expect(await colours()).toBeGreaterThan(50);

  await page.evaluate(() => DV.viewportGrid.controllers[0].setTileGrid("2x2"));
  await expect(page.locator(".viewer-cad-marks > svg")).toHaveCount(1); // the other three images have none
  await expect(marks(page)).toHaveCount(4);
  await expect(line(page)).toHaveText("CAD: 2 marks · 1 optional mark hidden · failed: Calcification Cluster");
});

test("a picture that is zoomed while it is put together has everything in one place", async ({ page }) => {
  await open(page);
  const zooms = await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    const svg = c.$root.find(".viewer-pr-annotations")[0];
    // The page empties and hides this overlay whenever it draws the image again, which it may still do meanwhile.
    const annotate = () => {
      svg.replaceChildren(document.createElementNS("http://www.w3.org/2000/svg", "g"));
      svg.style.display = "block";
    };
    annotate();
    const drawn = [];
    const rasterize = c.rasterizeAnnotationsSvg;
    c.rasterizeAnnotationsSvg = async function (...args) {
      drawn.push(c.viewerImageState.zoom);
      const image = await rasterize.apply(this, args);
      if (drawn.length === 1) {
        c.viewerImageState.zoom = 2;
        annotate();
      }
      return image;
    };
    const draw = c.cadLayer.drawToCanvas;
    c.cadLayer.drawToCanvas = function (ctx) { drawn.push(`marks ${c.viewerImageState.zoom}`); return draw.call(this, ctx); };
    const { canvas } = await c._composeViewportCanvas();
    return [...drawn, !!canvas];
  });
  expect(zooms).toEqual([1, 2, "marks 2", true]);
});

test("marks of a report or an image that is replaced go at once, and come with the study's new metadata", async ({ page }) => {
  await open(page);
  await toggle(page);
  await expect(marks(page)).toHaveCount(4);
  const seen = await page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    const entry = c.studyEntry;
    const view = DV.studyViews.list().find((x) => x.name === "CAD marks");
    const now = () => [document.querySelectorAll(".viewer-cad-marks .measure-cad").length, document.querySelector(".hud-cad").textContent];
    const tell = (what, sops, more) => {
      view[what]({ studyUid: entry.studyInstanceUID, sops: new Set(sops), grid: DV.viewportGrid, studyStore: c.studyStore, ...more });
      return now();
    };
    const all = entry.metadata.series.flatMap((series) => series.instances);
    const report = all.find((x) => x.ContentSequence).SOPInstanceUID;
    const image = c.measureOverlay.context().metadata.SOPInstanceUID;
    const before = now();
    return [[report], [image]].map((sops) => {
      const gone = tell("replaced", sops);
      const still = tell("reread", sops, { entry, metadata: false });
      return [before, gone, still, tell("reread", sops, { entry, metadata: true })];
    });
  });
  const on = [4, "CAD: 2 marks · 1 optional mark hidden"];
  for (const steps of seen) expect(steps).toEqual([on, [0, ""], [0, ""], on]);
});
