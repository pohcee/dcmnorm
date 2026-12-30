// Segmentations over images (src/viewer/segmentation-*.js): the files of test/files/seg over the images they were made from, whose
// pixels are bright where a segment is (test/segmentation-fixtures.mjs). So where a mask has to be is read from the picture.
const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { openList, openRow, rows } = require("./list-helpers");
const { openFiles } = require("./write-helpers");
const { pane, load, open, settle } = require("./segment-helpers");

// The pane's own picture, without what the viewer writes over it, is kept in the page as window.__pictures[name].
async function picture(page, name) {
  await settle(page);
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("[class*='viewport-hud'], .viewer-measurements, .viewport-orientation-cube, .tile-labels")) el.style.visibility = "hidden";
  });
  const png = await pane(page).locator(".viewport-area").screenshot();
  await page.evaluate(async ([key, data]) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
    const canvas = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height });
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    (window.__pictures ||= {})[key] = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  }, [name, png.toString("base64")]);
}

const style = (page, change) => page.evaluate((c) => DV.segmentations.setStyle(c), change);
const showAll = (page, visible) => page.evaluate((v) => DV.segmentations.all().forEach((r) => DV.segmentations.setVisible({ segmentation: r.id }, v)), visible);

// Which segment each pixel of the picture is of: by its brightness, and by the mask's colour over it. How many differ, and how many there are.
async function compare(page, colours = { 1: [220, 40, 40], 2: [40, 90, 200] }) {
  await showAll(page, false);
  await picture(page, "bare");
  await showAll(page, true);
  await style(page, { mode: "fill", opacity: 1 });
  await picture(page, "over");
  return page.evaluate((c) => {
    const colours = c;
    const { bare, over } = window.__pictures;
    const near = (at, c) => c.every((v, k) => Math.abs(over.data[at + k] - v) < 6);
    const counts = { 1: 0, 2: 0, wrong: 0, coloured: 0 };
    const { width, height } = bare;
    const kind = (i) => { // 200 and 120 of 0..220 become 232 and 139 grey, 20 becomes 23
      const v = bare.data[i * 4];
      return v > 225 ? 1 : v > 130 && v < 148 ? 2 : v < 32 ? 0 : -1; // -1: between two pixels, where the picture is blended
    };
    const D = 3; // the same this far around it: between two pixels of the image the picture passes through every grey
    for (let y = D; y < height - D; y++) {
      for (let x = D; x < width - D; x++) {
        const i = y * width + x;
        const at = kind(i);
        const want = [i - D, i + D, i - D * width, i + D * width].every((j) => kind(j) === at) ? at : -1;
        const shown = near(i * 4, colours[1]) ? 1 : near(i * 4, colours[2]) ? 2 : 0;
        if (shown) counts.coloured += 1;
        if (want < 0) continue;
        if (want) counts[want] += 1;
        if (shown !== want) counts.wrong += 1;
      }
    }
    return counts;
  }, colours);
}

test("a segmentation lies on its image at every zoom, rotation and flip", async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await open(page, testInfo, "ct", ["binary"]);
  await page.evaluate(() => DV.segmentations.goTo({ segmentation: DV.segmentations.all()[0].id }));
  for (const zoom of [1, 0.37, 2.6]) {
    for (const rotation of [0, 90, 180, 270]) {
      for (const [flipH, flipV] of [[false, false], [true, false], [false, true]]) {
        await page.evaluate((view) => {
          const c = DV.viewportGrid.activeController;
          c.viewerImageState = { ...c.viewerImageState, ...view };
          c.applyViewerImageState();
        }, { zoom, rotation, flipH, flipV, panX: 11, panY: -7 });
        const counts = await compare(page);
        const what = JSON.stringify({ zoom, rotation, flipH, flipV, counts });
        expect(counts[1] + counts[2], what).toBeGreaterThan(300);
        expect(counts.wrong / (counts[1] + counts[2]), what).toBeLessThan(0.01);
      }
    }
  }
});

test("each frame of a cine has its own mask, and never another frame's", async ({ page }, testInfo) => {
  const S = await open(page, testInfo, "us", ["cine"]);
  await page.evaluate(() => DV.segmentations.setStyle({ mode: "fill", opacity: 1 }));
  // Whatever is drawn: which frame is on the screen, and which pixels of the mask are over it.
  await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    window.__seen = [];
    const layer = c.segmentationLayer;
    const render = layer.render.bind(layer);
    layer.render = (options) => {
      render(options);
      const canvas = layer.canvas;
      const at = (x, y) => {
        if (!canvas || canvas.style.display === "none") return 0;
        const [sx, sy] = c.measureOverlay.context().projection.toScreen([x + 0.5, y + 0.5]);
        const k = canvas.width / canvas.clientWidth;
        const [r, , b, a] = canvas.getContext("2d").getImageData(Math.floor(sx * k), Math.floor(sy * k), 1, 1).data;
        return a < 200 ? 0 : r > b ? 1 : 2;
      };
      window.__seen.push({ drawn: c._drawnKey, frame: c.selectedFrameIndex, values: [at(10, 10), at(10, 28), at(34, 7)] });
    };
  });
  await page.evaluate(() => DV.viewportGrid.activeController.startMultiframePlayback());
  await page.waitForTimeout(3000);
  await page.evaluate(() => DV.viewportGrid.activeController.stopMultiframePlayback());
  const seen = await page.evaluate(() => window.__seen);
  const frames = new Set();
  for (const { drawn, frame, values } of seen) {
    expect(drawn.endsWith(`${frame}`), `${drawn} ${frame}`).toBe(true);
    expect(values, `frame ${frame}`).toEqual([[10, 10], [10, 28], [34, 7]].map(([x, y]) => S.labelAt(frame, x, y)));
    frames.add(frame);
  }
  expect(frames.size).toBe(5);
});

test("an X-ray without a frame of reference", async ({ page }, testInfo) => {
  await open(page, testInfo, "dx", ["xray"]);
  const counts = await compare(page);
  expect(counts[2]).toBeGreaterThan(1000);
  expect(counts.wrong, JSON.stringify(counts)).toBeLessThan(50);
});

for (const name of ["binary_deflated", "labelmap", "labelmap_rle", "labelmap16"]) {
  test(`${name}: the same masks`, async ({ page }, testInfo) => {
    await open(page, testInfo, "ct", [name]);
    await page.evaluate(() => DV.segmentations.goTo({ segmentation: DV.segmentations.all()[0].id }));
    const colours = await page.evaluate(() => Object.fromEntries(DV.segmentations.all()[0].model.segments.map((s, i) => [i + 1, s.color])));
    const counts = await compare(page, colours);
    expect(counts[2]).toBeGreaterThan(1000);
    expect(counts.wrong, JSON.stringify(counts)).toBeLessThan(200);
  });
}

test("tiles: each cell has the segments of its own image", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", ["binary"]);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode.isDrawn)).toBe(true);
  const counts = await compare(page);
  expect(counts[1]).toBeGreaterThan(1000);
  expect(counts[2]).toBeGreaterThan(1000);
  expect(counts.wrong, JSON.stringify(counts)).toBeLessThan(200);
});

// ---- the Segments tab and the series list ----

const row = (page, name) => page.locator("#segments-list .seg-row", { hasText: name });
const shownSop = (page) => page.evaluate(() => DV.viewportGrid.activeController.getSelectedImageInstance().sopInstanceUID);

test("the Segments tab: names, sizes, the eye, a color, and going to a segment", async ({ page }, testInfo) => {
  const S = await open(page, testInfo, "ct", ["overlap"]);
  const tab = page.getByRole("tab", { name: "Segments" });
  await expect(tab).toBeVisible();
  await tab.click();
  // 330 + 27 pixels of 0.8 by 0.7 mm, on slices 0, 1 and 4, 2.5 mm apart, and the block over both.
  const expected = [0, 1, 4].reduce((n, k) => {
    for (let y = 0; y < 33; y++) for (let x = 0; x < 35; x++) if (S.labelAt(k, x, y) === 1 || (k === 1 && y >= 10 && y < 30 && x >= 10 && x < 15)) n++;
    return n;
  }, 0) * 0.8 * 0.7 * 2.5 / 1000;
  await expect(row(page, "Liver").locator(".seg-size")).toHaveText(`${expected.toFixed(2)} mL`);
  await expect(row(page, "Spleen")).toContainText("synthetic-model");
  await row(page, "Spleen").locator(".seg-name").click();
  await expect.poll(() => shownSop(page)).toBe("1.2.826.0.1.3680043.10.1561.5"); // slice 1: the one with the most of it
  await row(page, "Liver").getByRole("button", { name: "Hide Liver" }).click();
  await expect(row(page, "Liver").getByRole("button", { name: "Show Liver" })).toBeFocused();
  expect(await page.evaluate(() => DV.segmentations.list().map((s) => s.segments.map((x) => x.visible)))).toEqual([[false, true]]);
  await row(page, "Spleen").locator("input[type=color]").fill("#00ff80");
  await page.locator("#segments-list").getByRole("button", { name: "Fill" }).click();
  await expect(page.locator("#segments-list").getByRole("button", { name: "Fill" })).toHaveAttribute("aria-pressed", "true");
  await settle(page);
  const colour = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const { canvas } = c.segmentationLayer;
    const [x, y] = c.measureOverlay.context().projection.toScreen([12.5, 15.5]); // in both segments
    const k = canvas.width / canvas.clientWidth;
    return Array.from(canvas.getContext("2d").getImageData(Math.floor(x * k), Math.floor(y * k), 1, 1).data);
  });
  expect(colour[1]).toBeGreaterThan(240);
  expect(colour[0]).toBeLessThan(10);
  expect(colour[3]).toBeGreaterThan(80);
  expect(colour[3]).toBeLessThan(100); // 0.35 of 255
});

test("a segmentation in the series list opens on its images, isn't hung by itself, and can be seen as plain frames", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", ["binary", "xray"]);
  expect(await page.evaluate(() => DV.viewportGrid.controllers.map((c) => c.selectedSeries && c.selectedSeries.modality).filter(Boolean))).toEqual(["CT"]);
  await openRow(page, { kind: "segmentation" });
  await expect(page.locator("#viewer")).toContainText("is shown on its images");
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.modality)).toBe("CT");
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.getByRole("button", { name: "Show as plain frames" }).first().click();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.modality)).toBe("SEG");
  await expect(pane(page)).toHaveAttribute("data-picture", /./);
  await page.getByRole("button", { name: "Not as plain frames" }).first().click();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.modality)).toBe("CT");
});

test("all segmentations of a study go on and off with one click at their heading", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", ["binary", "fractional"]);
  await showAll(page, false);
  await openList(page.locator("#viewer .object-list").first());
  const all = page.locator('#viewer [data-ol-all="segmentation"]');
  const icons = rows(page, { kind: "segmentation" }).locator(".ol-icon");
  const on = () => icons.evaluateAll((list) => list.map((el) => el.getAttribute("aria-pressed")));
  await expect(all).toHaveAttribute("aria-pressed", "false");
  await icons.first().click();
  await expect(all).toHaveAttribute("aria-pressed", "mixed");
  await all.click();
  await expect(all).toHaveAttribute("aria-pressed", "true");
  expect(await on()).toEqual(["true", "true"]);
  await expect(all).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(all).toHaveAttribute("aria-pressed", "false");
  expect(await on()).toEqual(["false", "false"]);

  // And from the image.
  await pane(page).locator(".hud-objects").click();
  await page.getByText("Turn all on", { exact: true }).click();
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await pane(page).locator(".hud-objects").click();
  await page.getByText("Turn all off", { exact: true }).click();
  await expect(all).toHaveAttribute("aria-pressed", "false");
});

test("a segmentation in the study with another patient's ID is drawn, and the tab says both IDs", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", ["binary", "fractional"]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect(page.locator("#segments-list .seg-group")).toHaveCount(2);
  await expect(page.locator("#segments-list .seg-warning")).toHaveCount(0);
  await page.evaluate(() => {
    const [record] = DV.segmentations.records(DV.getStudyUid());
    record.patientId = "<b>OTHER</b>";
    DV.segmentations.changed([]);
  });
  await expect(page.locator("#segments-list .seg-warning")).toHaveText(["It says patient ID <b>OTHER</b>, the study SYN-SEG: check whose it is"]);
});

test("a segmentation whose images aren't there says so", async ({ page }, testInfo) => {
  const S = await load();
  const file = testInfo.outputPath("alone.dcm");
  fs.writeFileSync(file, S.segFile("xray"));
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [file]);
  await openRow(page, { kind: "segmentation" });
  await expect(pane(page).locator(".viewer-placeholder")).toHaveText("The images it belongs to are not in this study");
});

test("a saved picture of the pane has the segments, and so has a movie's frame", async ({ page }, testInfo) => {
  await open(page, testInfo, "us", ["cine"]);
  await page.evaluate(() => DV.segmentations.setStyle({ mode: "fill", opacity: 1 }));
  const shot = await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    const { blob } = await c.captureSnapshot();
    const bitmap = await createImageBitmap(blob);
    const canvas = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height });
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    const { data } = canvas.getContext("2d").getImageData(0, 0, bitmap.width, bitmap.height);
    let red = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] === 220 && data[i + 1] === 40 && data[i + 2] === 40) red += 1;
    return red / (data.length / 4);
  });
  expect(shot).toBeGreaterThan(0.05);
  const frames = await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    const made = DVMovieSave.framesForTest(c);
    const out = [];
    for (let i = 0; i < 5; i++) {
      const px = await made.frame(i);
      const at = (x, y) => Array.from(px.slice((y * made.width + x) * 4, (y * made.width + x) * 4 + 3));
      out.push([at(10, 10), at(10, 28)]);
    }
    made.close();
    return out;
  });
  const [red, blue] = [[220, 40, 40], [40, 90, 200]];
  expect(frames.map(([a, b]) => [JSON.stringify(a) === JSON.stringify(red), JSON.stringify(b) === JSON.stringify(blue)])).toEqual([[true, false], [true, true], [false, true], [false, false], [false, false]]);
});

test("the host reads them, changes what is seen, and is told of it", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", ["binary"]);
  const told = await page.evaluate(async () => {
    const { session } = DcmnormViewer;
    const all = [];
    const off = DV.viewerExtensions.hear("segmentations-changed", (detail) => all.push(detail));
    const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
    await wait();
    const { segmentations } = DV.viewerExtensions;
    const [one] = segmentations.list();
    segmentations.setVisible({ segmentation: one.id, segment: one.segments[0].uid }, false);
    segmentations.setVisible({ segmentation: one.id }, false);
    await wait();
    const went = await segmentations.goTo({ segmentation: one.id, segment: one.segments[0].uid });
    const not = await segmentations.goTo({ segmentation: "1.2.3" });
    await wait();
    off();
    return { all, went, not, session: !!session };
  });
  expect(told.went).toBe(true);
  expect(told.not).toBe(false);
  expect(told.all[0].segmentations[0].segments.map((s) => [s.name, s.color, s.frames])).toEqual([["Liver", "#dc2828", 3], ["Spleen", "#285ac8", 2]]);
  expect(told.all[1].changes.map((c) => [c.what, !!c.segment, c.by])).toEqual([["visible", true, "code"], ["visible", false, "code"]]);
  expect(told.all[1].segmentations[0].visible).toBe(false);
  expect(told.all[2].segmentations[0].visible).toBe(true); // going to it shows it
});
