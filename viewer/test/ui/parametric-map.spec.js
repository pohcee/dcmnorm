// Parametric maps over images (src/viewer/parametric-map-*.js): the files of test/files/pm, which highdicom wrote, over the images they name
// (test/segmentation-fixtures.mjs). A pixel of a map says where it is: x + 40 y + 1400 z of slice z, times and plus what its mapping has.
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");
const { pane, load, region, regionLines, settle } = require("./segment-helpers");

const ramp = (x, y, z) => x + 40 * y + 1400 * z;
const pmFile = (name) => path.join(__dirname, "../../../test/files/pm", `${name}.dcm`);

async function open(page, testInfo, maps, { kind = "ct", isAlone = false } = {}) {
  const S = await load();
  const wasm = await (await import(path.join(__dirname, "../fixtures.mjs"))).loadWasm();
  const files = isAlone ? [] : S.sourceImages(wasm, kind).map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [...files, ...maps.map(pmFile)]);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

// The pane shows slice `z`, with its map.
async function show(page, z) {
  await page.evaluate((i) => DV.parametricMaps._showImage(DV.viewportGrid.activeController, (() => {
    const { studyEntry: entry, selectedSeries: series } = DV.viewportGrid.activeController;
    return { entry, seriesIndex: entry.seriesList.indexOf(series), series, instance: DV.getSeriesImageInstances(series)[i], frame: 0 };
  })()), z);
  await page.waitForFunction((i) => DV.viewportGrid.activeController.shownSopInstanceUID === DV.getSeriesImageInstances(DV.viewportGrid.activeController.selectedSeries)[i].sopInstanceUID, z);
  await drawn(page);
}
const drawn = async (page) => {
  await page.waitForFunction(() => {
    const { maps } = DV.viewportGrid.activeController.segmentationLayer;
    return maps.parts.length > 0 && maps.parts.every((p) => p.maps.every((m) => m.tiles.length > 0));
  });
  await settle(page);
};

// Where a pixel of the image is on the screen.
const onScreen = (page, x, y) => page.evaluate(([px, py]) => {
  const { maps } = DV.viewportGrid.activeController.segmentationLayer;
  const [a, b, c, d, e, f] = maps.parts[0].toScreen;
  const r = maps._area().getBoundingClientRect();
  return { x: r.left + a * px + c * py + e, y: r.top + b * px + d * py + f };
}, [x + 0.5, y + 0.5]);

async function probe(page, x, y) {
  const at = await onScreen(page, x, y);
  await page.mouse.move(at.x + 1, at.y);
  await page.mouse.move(at.x, at.y);
  await settle(page);
  return pane(page).locator(".viewport-probe-value").textContent();
}


const at = (page, index) => page.evaluate((i) => DV.parametricMaps.list()[i], index);
const setStyle = (page, change, id = null) => page.evaluate(([c, i]) => DV.parametricMaps.setStyle(i || DV.parametricMaps.all()[0].id, c), [change, id]);

// How far the pane's pixels are from what the values make of them, over the middle of `points` of the image: the largest difference of any colour.
async function worst(page, points, colorOf) {
  await page.mouse.move(5, 5);
  await settle(page);
  const places = [];
  for (const [x, y] of points) places.push(await onScreen(page, x, y));
  const png = await page.screenshot();
  const seen = await page.evaluate(async ([data, where]) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
    const canvas = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height });
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    return where.map((p) => [...ctx.getImageData(Math.round(p.x), Math.round(p.y), 1, 1).data.slice(0, 3)]);
  }, [png.toString("base64"), places]);
  return Math.max(...seen.map((rgb, i) => Math.max(...rgb.map((v, k) => Math.abs(v - colorOf(points[i])[k])))));
}

test("a map lies on its images: its colours and its value under the pointer, slice by slice", async ({ page }, testInfo) => {
  await open(page, testInfo, ["two"]);
  await drawn(page);
  for (const z of [0, 2, 4]) {
    await show(page, z);
    // 200 or 20 of the image itself is there too: only the map's part is looked at.
    expect(await probe(page, 10, 12)).toMatch(new RegExp(`(^| )Ktrans ${(ramp(10, 12, z) / 1000).toFixed(3)} 1/min$`));
    expect(await probe(page, 34, 32)).toMatch(new RegExp(`Ktrans ${(ramp(34, 32, z) / 1000).toFixed(3)} 1/min$`));
  }
  // What has no value says so, and has no colour.
  await show(page, 0);
  expect(await probe(page, 0, 0)).toMatch(/Ktrans: no value$/);
  expect(await probe(page, 1, 0)).toMatch(/Ktrans: no value$/);
  // The other map of the file, in its own unit and range.
  await page.locator("#sidebar-tab-segments").click();
  await expect(page.locator("#sidebar-tab-segments")).toHaveText("Maps");
  await page.locator("[data-map-pick]").selectOption({ label: "T1 Map [ms]" });
  await drawn(page);
  expect(await probe(page, 10, 12)).toMatch(new RegExp(`T1 Map ${ramp(10, 12, 0) * 2.5 + 300}(\\.\\d+)? ms$`));
  await expect(pane(page).locator(".viewer-map-bar .fusion-colorbar-unit")).toHaveText("ms");
});

test("its colours are those of its values at every zoom, rotation and flip", async ({ page }, testInfo) => {
  await open(page, testInfo, ["two"]);
  await drawn(page);
  await setStyle(page, { colormap: "grayscale", low: 0, high: 1.4, opacity: 1, below: true });
  const grey = ([x, y]) => {
    const v = (Math.min(255, Math.floor((ramp(x, y, 0) / 1000 / 1.4) * 256)) + 0.5) / 256;
    return [v, v, v].map((c) => Math.round(c * 255));
  };
  const points = [[3, 1], [30, 2], [17, 16], [2, 30], [33, 31], [12, 9], [25, 25]];
  for (const view of [{ zoom: 1 }, { zoom: 0.6, rotation: 90 }, { zoom: 0.8, rotation: 180, flipH: true }, { zoom: 0.7, rotation: 270, flipV: true, panX: 40, panY: -25 }]) {
    await page.evaluate((v) => {
      const c = DV.viewportGrid.activeController;
      c.viewerImageState = { ...c.viewerImageState, rotation: 0, flipH: false, flipV: false, panX: 0, panY: 0, ...v };
      c.applyViewerImageState();
    }, view);
    expect(await worst(page, points, grey), JSON.stringify(view)).toBeLessThanOrEqual(2);
  }
  // At or below the lower end nothing is drawn, unless that is asked for.
  await setStyle(page, { low: 0.5, high: 1.4, below: false });
  expect(await worst(page, [[25, 3]], () => [23, 23, 23])).toBeLessThanOrEqual(2); // the image: 20 of 0 to 220
  await setStyle(page, { below: true });
  expect(await worst(page, [[25, 3]], () => [0, 0, 0])).toBeLessThanOrEqual(2);
});

test("whole numbers with another slope in each frame, and what is mapped to nothing", async ({ page }, testInfo) => {
  await open(page, testInfo, ["integer"]);
  await drawn(page);
  for (const z of [0, 3]) {
    await show(page, z);
    const slope = 0.5 + (4 - z) / 8; // its frames go from the last slice to the first
    const value = ramp(5, 20, z) * slope - 1.5;
    const said = await probe(page, 5, 20);
    const [, number, unit] = /Apparent Diffusion Coefficient ([\d.]+) (.*)$/.exec(said);
    expect(Math.abs(Number(number) - value), said).toBeLessThan(6);
    expect(unit).toBe("µm²/s");
  }
  await show(page, 4);
  expect(await probe(page, 5, 20)).toMatch(/: no value$/); // over 6000
});

test("an image's own map with two mappings, and a table: which one is shown is said", async ({ page }, testInfo) => {
  await open(page, testInfo, ["double", "table"]);
  await drawn(page);
  await page.locator("#sidebar-tab-segments").click();
  expect(await probe(page, 10, 12)).toMatch(/T1 Map \(T1 in ms\) 70\.0\d* ms$/);
  await page.locator("[data-map-pick]").first().selectOption("1");
  await drawn(page);
  expect(await probe(page, 10, 12)).toMatch(/T1 Map \(T1 in s\) 0\.0700\d* s$/);
  // One at a time: the other one takes the eye.
  const rows = page.locator("[data-map-record]");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toHaveClass(/seg-off/);
  await rows.nth(1).getByRole("button", { name: "Show" }).click();
  await rows.nth(0).getByRole("button", { name: "Hide" }).click();
  await drawn(page);
  const stored = ramp(10, 12, 0) % 50;
  const said = await probe(page, 10, 12);
  expect(said).toContain("Score");
  expect(said).toMatch(new RegExp(`${((stored - 5) ** 2 / 8).toFixed(1)}\\d* no unit$`));
  await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(1);
  await expect(pane(page).locator(".viewer-map-bar .fusion-colorbar-unit")).toHaveText("no unit");
});

// Mean, sample standard deviation, lowest, highest and count.
function numbers(values) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return [mean, Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1)), Math.min(...values), Math.max(...values), values.length];
}

test("a region has the numbers of the map's own pixels beside those of the image", async ({ page }, testInfo) => {
  await open(page, testInfo, ["two"]);
  await show(page, 2);
  const isIn = { rect: (x, y) => x >= 6 && x < 17 && y >= 8 && y < 21, ellipse: (x, y) => ((x + 0.5 - 11.5) / 5.5) ** 2 + ((y + 0.5 - 14.5) / 6.5) ** 2 <= 1 };
  for (const type of ["rect", "ellipse"]) {
    const values = [];
    for (let y = 0; y < 35; y++) for (let x = 0; x < 40; x++) if (isIn[type](x, y)) values.push(ramp(x, y, 2) / 1000);
    const [mean, sd, min, max, n] = numbers(values);
    const lines = await region(page, type, [[6, 8], [17, 21]]);
    expect(lines.some((l) => /^Mean /.test(l)), "the image's own").toBe(true);
    expect(lines.slice(-2)).toEqual([`Ktrans: mean ${mean.toFixed(3)} 1/min, SD ${sd.toFixed(3)}`, `Min ${min.toFixed(3)}  Max ${max.toFixed(3)}  Pixels ${n}`]);
  }
  // Pixels without a value aren't counted.
  await show(page, 0);
  expect((await region(page, "rect", [[0, 0], [2, 2]])).slice(-1)[0]).toMatch(/Pixels 2$/);
  // Of what is shown: the other map of the file, another slice's own, none without the map.
  await page.evaluate(() => DV.parametricMaps.setMap(DV.parametricMaps.all()[0].id, 1));
  await drawn(page);
  expect((await regionLines(page)).slice(-2)[0]).toMatch(/^T1 Map: mean .* ms, SD /);
  await page.evaluate(() => DV.parametricMaps.setVisible(DV.parametricMaps.all()[0].id, false));
  await settle(page);
  expect((await regionLines(page)).join()).not.toContain("T1 Map");
});

test("the tab and the keys: range, colours, opacity, and back", async ({ page }, testInfo) => {
  await open(page, testInfo, ["two"]);
  await drawn(page);
  const bar = pane(page).locator(".viewer-map-bar");
  await bar.click();
  await expect(page.locator("#sidebar-tab-segments")).toHaveAttribute("aria-selected", "true");
  const high = page.locator('[data-map-style="high"]');
  await high.fill("0.8");
  await high.press("Enter");
  await expect(bar.locator(".fusion-colorbar-high")).toHaveText("0.800");
  // An upper end under the lower one can't be: the field has what holds again.
  await high.fill("-3");
  await high.press("Enter");
  await expect(high).toHaveValue("0.8");
  await page.locator('[data-map-style="colormap"]').selectOption("jet");
  await page.locator('[data-map-style="smooth"]').check();
  await page.locator('[data-map-style="opacity"]').fill("0.3");
  expect((await at(page, 0)).style).toEqual({ colormap: "jet", range: [0, 0.8], opacity: 0.3, below: false, smooth: true });
  await page.getByRole("button", { name: "Reset range" }).click();
  expect((await at(page, 0)).style.range).toEqual([0, 1]);
  // Dragging the bar: to the right widens, up raises.
  const box = await bar.boundingBox();
  await page.mouse.move(box.x + 5, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 35, box.y + 30, { steps: 3 });
  await page.mouse.up();
  const { range } = (await at(page, 0)).style;
  expect(range[1] - range[0]).toBeCloseTo(1.1, 5);
  await pane(page).locator(".viewport-area").click({ position: { x: 60, y: 300 } });
  await page.keyboard.press("]");
  expect((await at(page, 0)).style.opacity).toBe(0.4);
  await page.keyboard.press("h");
  expect((await at(page, 0)).visible).toBe(false);
  await expect(bar).toHaveCount(0);
  await page.keyboard.press("h");
  expect((await at(page, 0)).visible).toBe(true);
  await expect(bar).toHaveCount(1);
});

test("a map in the series list opens on its images; without them it is shown as the images that it has", async ({ page }, testInfo) => {
  await open(page, testInfo, ["integer", "two"]);
  await drawn(page);
  const thumbs = page.locator(".thumb-item");
  await thumbs.filter({ hasText: "TWO" }).or(thumbs.nth(2)).first().click();
  await expect(page.locator("#status-text, .status-text").first()).toBeAttached();
  await expect.poll(() => page.evaluate(() => DV.parametricMaps.all().filter((r) => r.visible).length)).toBe(1);
  await open(page, testInfo, ["integer"], { isAlone: true });
  expect(await page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.representative.kind)).toBe("image");
  expect(await page.evaluate(() => DV.parametricMaps.list().length)).toBe(0);
});

test("in tiles each cell has the values of its own image under the pointer, and all of them one scale", async ({ page }, testInfo) => {
  await open(page, testInfo, ["two"]);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode.isDrawn)).toBe(true);
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.segmentationLayer.maps.parts.filter((p) => p.maps.every((m) => m.tiles.length)).length)).toBe(4);
  await settle(page);
  const cells = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const { maps } = c.segmentationLayer;
    const sops = DV.getSeriesImageInstances(c.selectedSeries).map((i) => i.sopInstanceUID);
    const r = maps._area().getBoundingClientRect();
    return maps.parts.map(({ image, toScreen: [a, b, c1, d, e, f] }) => ({ z: sops.indexOf(image.sop), x: r.left + a * 10.5 + c1 * 12.5 + e, y: r.top + b * 10.5 + d * 12.5 + f }));
  });
  expect(cells.map((cell) => cell.z)).toEqual([0, 1, 2, 3]);
  for (const { z, x, y } of cells) {
    await page.mouse.move(x + 1, y);
    await page.mouse.move(x, y);
    await settle(page);
    await expect(pane(page).locator(".viewport-probe-value")).toHaveText(new RegExp(`Ktrans ${(ramp(10, 12, z) / 1000).toFixed(3)} 1/min$`));
  }
  await expect(pane(page).locator(".viewer-map-bar")).toHaveCount(1); // one scale for all of them
});

test("a map in the study with another patient's ID is drawn, and the tab says both IDs", async ({ page }, testInfo) => {
  await open(page, testInfo, ["two"]);
  await drawn(page);
  await page.locator("#sidebar-tab-segments").click();
  await expect(page.locator("#maps-list [data-map-record]")).toHaveCount(1);
  await expect(page.locator("#maps-list .seg-warning")).toHaveCount(0);
  await page.evaluate(() => {
    const [record] = DV.parametricMaps.all();
    record.patientId = "<b>OTHER</b>";
    DV.parametricMaps.setVisible(record.id, true, "reader");
    DV.parametricMapPanel.show(record.id);
    DV.parametricMaps.changed([]);
  });
  await expect(page.locator("#maps-list .seg-warning")).toHaveText(["It says patient ID <b>OTHER</b>, the study SYN-SEG: check whose it is"]);
});

test("a press on a button of a map outlives its list being drawn again, and so does an open note", async ({ page }, testInfo) => {
  await open(page, testInfo, ["two"]);
  await drawn(page);
  await page.locator("#sidebar-tab-segments").click();
  await page.evaluate(() => {
    DV.parametricMaps.all()[0].warnings = ["One", "Two"];
    DV.parametricMapPanel.refresh();
  });
  const note = page.locator("#maps-list details");
  await note.locator("summary").click();
  const eye = page.locator("#maps-list .seg-eye");
  const box = await eye.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.evaluate(() => {
    const [record] = DV.parametricMaps.all();
    DV.parametricMaps.setStyle(record.id, { opacity: 0.25 });
    DV.parametricMapPanel.refresh();
  });
  await expect(page.locator("#maps-list .seg-value")).toHaveText("25%");
  await expect(note).toHaveAttribute("open", "");
  await page.mouse.up();
  await expect(eye).toHaveAttribute("aria-pressed", "false");
});
