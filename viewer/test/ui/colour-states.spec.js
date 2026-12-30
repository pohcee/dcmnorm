const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, opfsStudy, startOnOpfs, opfsFiles, readStored } = require("./write-helpers");

// A pane's colours saved to the study as a presentation state and shown again from it (src/viewer/colour-state.js,
// src/core/objects/colour-state.js): a PET through a colour map, and a PET over its CT.

const FOLDER = "colours";
// The PET's values are stored with another slope for each slice, as scanners write them.
const PET = { series: 2, modality: "PT", rowMm: 4, colMm: 3, origin: [1, -2, 0], slope: (k) => 1 / 2 ** (k % 4) };

async function open(page, testInfo, stacks) {
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-colours-"));
  const studies = path.join(dir, FOLDER);
  fs.mkdirSync(studies);
  for (const f of stacks.flatMap((stack) => F.gridStack(wasm, stack))) fs.writeFileSync(path.join(studies, f.name), f.bytes);
  await initPage(page);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, FOLDER, studies);
  fs.rmSync(dir, { recursive: true, force: true });
  await startOnOpfs(page, FOLDER);
}

const thumb = (page, text) => page.locator(".thumb-item", { hasText: text });
const start = async (page, modality) => {
  await page.evaluate(async (m) => {
    const c = DV.viewportGrid.controllers[0];
    await c.loadStudySeries(c.studyEntry, c.studyEntry.seriesList.findIndex((s) => s.modality === m), { byReader: true });
  }, modality);
  await page.waitForFunction(() => {
    const c = DV.viewportGrid.controllers[0];
    return c._currentDisplayMode === "client" && c.mprController.isResidentVolumeFor(c.selectedSeries);
  }, null, { timeout: 30000 });
};
const layers = (page) => page.evaluate(() => { const f = DV.viewportGrid.controllers[0]._fusion; return f ? f.kept() : null; });
const window = (page) => page.evaluate(() => DV.viewportGrid.controllers[0]._fusion.baseWindow());
const picture = (page) =>
  page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    c._fusion.redraw();
    const canvas = c.getGpuCanvasElement();
    const g = new OffscreenCanvas(48, 36).getContext("2d");
    g.drawImage(canvas, 0, 0, 48, 36);
    return [...g.getImageData(0, 0, 48, 36).data];
  });
const farthest = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
const save = (page) => page.evaluate(() => DV.PaneFusion.perform("save-colours", DV.viewportGrid, DV.viewportGrid.controllers[0]));
const openState = (page) =>
  page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    await c.loadStudySeries(c.studyEntry, c.studyEntry.seriesList.findIndex((s) => s.modality === "PR"), { byReader: true });
  });

test("a series in the colours of a map is saved, and shown so again from the study", async ({ page }, testInfo) => {
  await open(page, testInfo, [{ ...PET, series: 1 }]);
  await start(page, "PT");
  await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    c.updateWindowLevel(900, 1500);
    DV.PaneFusion.for(c).setBaseColormap("hot-metal-blue");
    await c.renderCurrentSeriesImage();
  });
  const before = await window(page);
  const shown = await picture(page);
  expect(await save(page)).toBe(true);
  const [file] = await opfsFiles(page, FOLDER);
  const json = await readStored(page, FOLDER, file);
  expect(json["00080016"].Value[0]).toBe("1.2.840.10008.5.1.4.1.1.11.3");

  // The same again replaces it.
  expect(await save(page)).toBe(true);
  expect(await opfsFiles(page, FOLDER)).toHaveLength(2);

  await page.reload();
  await page.waitForFunction(() => !!globalThis.DcmnormViewer);
  await startOnOpfs(page, FOLDER);
  expect(await page.evaluate(() => DV.viewportGrid.controllers[0].studyEntry.seriesList.filter((s) => s.modality === "PR").flatMap((s) => s.instances).length)).toBe(1);
  await openState(page);
  await expect.poll(() => layers(page), { timeout: 30000 }).toMatchObject({ base: "hot-metal-blue", overlay: null });
  const after = await window(page);
  expect(after.center).toBeCloseTo(before.center, 3);
  expect(after.width).toBeCloseTo(before.width, 3);
  await expect.poll(async () => farthest(await picture(page), shown), { timeout: 20000 }).toBeLessThanOrEqual(2);
  // Another series of the pane has no colours of the state's.
  await start(page, "PT");
  expect(await layers(page)).toBe(null);
});

test("a PET over its CT is saved, and shown so again from the study", async ({ page }, testInfo) => {
  await open(page, testInfo, [{ series: 1, rowMm: 2, colMm: 2 }, PET]);
  await start(page, "CT");
  await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    c.updateWindowLevel(800, 1200);
    await c.renderCurrentSeriesImage();
    const fusion = DV.PaneFusion.for(c);
    await fusion.startOverlay(c.studyEntry, c.studyEntry.seriesList.find((s) => s.modality === "PT"), { colormap: "pet", opacity: 0.4, window: { low: 200, width: 1300 } });
  });
  const kept = await layers(page);
  expect(kept.overlay).toMatchObject({ colormap: "pet", opacity: 0.4 });
  const before = await window(page);
  const shown = await picture(page);
  expect(await save(page)).toBe(true);
  const [file] = await opfsFiles(page, FOLDER);
  const json = await readStored(page, FOLDER, file);
  expect(json["00080016"].Value[0]).toBe("1.2.840.10008.5.1.4.1.1.11.4");
  expect(json["00700402"].Value.map((side) => side["00700405"].Value[0])).toEqual(["UNDERLYING", "SUPERIMPOSED"]);

  await page.reload();
  await page.waitForFunction(() => !!globalThis.DcmnormViewer);
  await startOnOpfs(page, FOLDER);
  await openState(page);
  await expect.poll(async () => ((await layers(page)) || {}).overlay, { timeout: 30000 }).toMatchObject({ colormap: "pet", series: kept.overlay.series });
  await page.waitForFunction(() => DV.viewportGrid.controllers[0]._fusion.overlay.state === "ready", null, { timeout: 30000 });
  const again = await layers(page);
  expect(again.overlay.opacity).toBeCloseTo(0.4, 5);
  expect(again.overlay.window.low).toBeCloseTo(200, 2);
  expect(again.overlay.window.width).toBeCloseTo(1300, 2);
  const after = await window(page);
  expect(after.center).toBeCloseTo(before.center, 3);
  expect(after.width).toBeCloseTo(before.width, 3);
  await expect.poll(async () => farthest(await picture(page), shown), { timeout: 20000 }).toBeLessThanOrEqual(2);
  await expect(page.locator(".hud-objects .is-warning").first()).toBeHidden();
});

test("a state whose colours are its own is shown in them, and one that can't be shown in colour says why", async ({ page }, testInfo) => {
  await open(page, testInfo, [{ ...PET, series: 1 }]);
  await start(page, "PT");
  await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    // Red below the middle, green above it: none of the viewer's maps.
    const rgba = Uint8Array.from({ length: 1024 }, (_, i) => (i % 4 === 3 ? 255 : i % 4 === (i < 512 ? 0 : 1) ? 200 : 0));
    DV.cmAddColormap("ps:test", rgba);
    DV.PaneFusion.for(c).setBaseColormap("ps:test");
    await c.renderCurrentSeriesImage();
  });
  expect(await save(page)).toBe(true);
  await page.reload();
  await page.waitForFunction(() => !!globalThis.DcmnormViewer);
  await startOnOpfs(page, FOLDER);
  await openState(page);
  await expect.poll(async () => ((await layers(page)) || {}).base, { timeout: 30000 }).toMatch(/^ps:2\.25\./);
  const colours = await page.evaluate(() => {
    const table = DV.cmBuildLookupTable(DV.viewportGrid.controllers[0]._fusion.baseColormap);
    return [0, 127, 128, 255].map((i) => [...table.slice(i * 4, i * 4 + 3)]);
  });
  expect(colours).toEqual([[200, 0, 0], [200, 0, 0], [0, 200, 0], [0, 200, 0]]);

  await page.evaluate(() => { DV.PaneFusion.unavailableReason = () => "no volume here"; });
  await start(page, "PT");
  await openState(page);
  await expect(page.locator(".hud-objects .is-warning").first()).toBeVisible();
  await page.locator(".hud-objects").first().click();
  await expect(page.locator(".vp-ctx-note", { hasText: "Shown without its colours: no volume here" })).toBeVisible();
  expect(await layers(page)).toBe(null);
});

test("two frames of reference: the registration has to be in the study, and the state brings the two together again", async ({ page }, testInfo) => {
  await open(page, testInfo, [{ series: 1, rowMm: 2, colMm: 2 }, { ...PET, frame: 8 }]);
  await start(page, "CT");
  const fuse = () =>
    page.evaluate(async () => {
      const c = DV.viewportGrid.controllers[0];
      await DV.PaneFusion.for(c).startOverlay(c.studyEntry, c.studyEntry.seriesList.find((s) => s.modality === "PT"));
      return !!c._fusion.overlay && c._fusion.overlay.state;
    });
  expect(await fuse()).toBe(false);
  // The reader's own registration, 5 mm along x: not in the study yet.
  await page.evaluate(() => {
    DV.viewportGrid.setLayout("1x2");
    DV.viewportGrid.controllers[1].loadStudySeries(DV.viewportGrid.controllers[0].studyEntry, DV.viewportGrid.controllers[0].studyEntry.seriesList.findIndex((s) => s.modality === "PT"), { byReader: true });
  });
  await page.waitForFunction(() => DV.viewportGrid.controllers[1].mprController.isResidentVolumeFor(DV.viewportGrid.controllers[1].selectedSeries), null, { timeout: 30000 });
  await page.evaluate((org) => {
    DV.viewportGrid.setLinkEnabled(true);
    const { registry } = DV.viewportGrid.paneLink;
    registry.setEdge({ moving: `${org}.8`, fixed: `${org}.9`, matrix: [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], source: "manual", type: "translation" });
  }, "1.2.826.0.1.3680043.10.1512.33");
  expect(await fuse()).toBe("ready");
  const why = () => page.evaluate(() => DV.colourStates.refusal(DV.viewportGrid.controllers[0]));
  expect(await why()).toBe("Save the registration to the study first");
  expect(await save(page)).toBe(false);
  await page.evaluate(() => DV.viewportGrid.paneLink.registration.perform("save", DV.viewportGrid.controllers[1]));
  await expect.poll(why, { timeout: 15000 }).toBe(null);
  expect(await save(page)).toBe(true);
  const saved = await Promise.all((await opfsFiles(page, FOLDER)).map((file) => readStored(page, FOLDER, file)));
  const [reg, state] = ["1.2.840.10008.5.1.4.1.1.66.1", "1.2.840.10008.5.1.4.1.1.11.4"].map((uid) => saved.find((json) => json["00080016"].Value[0] === uid));
  expect(JSON.stringify(state["00700404"])).toContain(reg["00080018"].Value[0]);

  await page.reload();
  await page.waitForFunction(() => !!globalThis.DcmnormViewer);
  await startOnOpfs(page, FOLDER);
  expect(await page.evaluate(() => DV.viewportGrid.paneLink.enabled)).toBe(false);
  await openState(page);
  await page.waitForFunction(() => DV.viewportGrid.controllers[0]._fusion?.overlay?.state === "ready", null, { timeout: 30000 });
  expect(await page.evaluate(() => { const f = DV.viewportGrid.controllers[0]._fusion; return [f.isAligned(), f.overlay.transform.matrix[3]]; })).toEqual([true, 5]);
});

for (const [name, stacks] of Object.entries({ "a colour map": [{ ...PET, series: 1, tiltMm: 1 }], "a fusion": [{ series: 1, rowMm: 2, colMm: 2, tiltMm: 1 }, PET] })) {
  test(`${name} over a tilted series is saved from its planes, and its state is in colour there and says so`, async ({ page }, testInfo) => {
    const isFusion = stacks.length > 1;
    await open(page, testInfo, stacks);
    const load = () => page.evaluate(async (m) => {
      const c = DV.viewportGrid.controllers[0];
      await c.loadStudySeries(c.studyEntry, c.studyEntry.seriesList.findIndex((s) => s.modality === m), { byReader: true });
    }, isFusion ? "CT" : "PT");
    const plane = () => page.evaluate(async () => {
      const c = DV.viewportGrid.controllers[0];
      await c.activateMpr("axial");
      for (let i = 0; i < 400 && !c.mprController.gpuMode; i += 1) await new Promise((r) => setTimeout(r, 25));
    });
    const hasColour = () => picture(page).then((data) => data.some((v, i) => i % 4 === 0 && Math.abs(v - data[i + 2]) > 30));
    await load();
    await plane();
    await page.evaluate(async (fuses) => {
      const c = DV.viewportGrid.controllers[0];
      const fusion = DV.PaneFusion.for(c);
      if (fuses) await fusion.startOverlay(c.studyEntry, c.studyEntry.seriesList.find((s) => s.modality === "PT"), { colormap: "hot-iron", opacity: 0.6, window: { low: 0, width: 200 } });
      else fusion.setBaseColormap("hot-iron");
    }, isFusion);
    await expect.poll(hasColour, { timeout: 20000 }).toBe(true);
    expect(await save(page)).toBe(true);

    await page.reload();
    await page.waitForFunction(() => !!globalThis.DcmnormViewer);
    await startOnOpfs(page, FOLDER);
    await openState(page);
    await expect(page.locator(".hud-fusion").first()).toContainText("only on planes", { timeout: 30000 });
    expect(await hasColour()).toBe(false);
    await plane();
    await expect.poll(hasColour, { timeout: 30000 }).toBe(true);
    await expect(page.locator(".hud-fusion").first()).not.toContainText("only on planes");
  });
}

test("the colours of a state are on its own images only, and there again when the reader comes back to them", async ({ page }, testInfo) => {
  await open(page, testInfo, [{ ...PET, series: 1 }]);
  await start(page, "PT");
  await page.evaluate(() => {
    DV.viewportGrid.controllers[0].updateWindowLevel(900, 1500);
    DV.PaneFusion.for(DV.viewportGrid.controllers[0]).setBaseColormap("hot-metal-blue");
    // Saved for the first three images, as another program may.
    const { getSeriesImageInstances } = DV;
    DV.getSeriesImageInstances = (series) => getSeriesImageInstances(series).slice(0, 3);
  });
  expect(await save(page)).toBe(true);
  await page.reload();
  await page.waitForFunction(() => !!globalThis.DcmnormViewer);
  await startOnOpfs(page, FOLDER);
  await openState(page);
  await expect.poll(() => layers(page), { timeout: 30000 }).toMatchObject({ base: "hot-metal-blue" });
  const isColour = async () => {
    const data = await picture(page);
    return data.some((v, i) => i % 4 === 0 && Math.abs(v - data[i + 2]) > 20);
  };
  const to = (n) => page.evaluate(async (n) => {
    const c = DV.viewportGrid.controllers[0];
    c.selectedSeriesImageIndex = n;
    c.onSelectionChanged();
    await c.renderCurrentSeriesImage();
  }, n);
  const bar = page.locator(".fusion-colorbar").first();
  await to(2);
  await expect.poll(isColour).toBe(true);
  await expect(bar).toBeVisible();
  await to(3);
  await expect.poll(isColour).toBe(false);
  await expect(bar).toBeHidden();
  await to(1);
  await expect.poll(isColour).toBe(true);
  await expect(bar).toBeVisible();
});
