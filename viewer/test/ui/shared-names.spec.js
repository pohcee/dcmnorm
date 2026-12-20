const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openKind, openFolder } = require("./write-helpers");

// What a reader does that needs one script to find another's function (names.spec.js checks the names themselves).

test("a length is drawn on an MPR plane, and is there again on the next visit of the plane", async ({ page }) => {
  await openKind(page, "mpr");
  await page.locator("#btn-tool-measure").click();
  const box = await page.locator(".viewport-pane").first().locator(".viewport-area").boundingBox();
  const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];
  await page.mouse.move(...at(0.45, 0.5));
  await page.mouse.down();
  await page.mouse.move(...at(0.5, 0.5), { steps: 4 });
  await page.mouse.move(...at(0.55, 0.5), { steps: 4 });
  await page.mouse.up();
  const label = page.locator(".viewport-pane").first().locator("svg.viewer-measurements text").first();
  await expect(label).toHaveText(/\d (mm|cm)/);
  const drawn = await page.evaluate(() => {
    const { measureOverlay, mprController } = DV.viewportGrid.controllers[0];
    const record = measureOverlay.visibleRecords(measureOverlay.context())[0];
    return { space: record.space, points: record.points, mpr: mprController.active };
  });
  expect(drawn.mpr).toBe(true);
  expect(drawn.space).toBe("patient");
  // The two points are apart along the patient's x only: the coronal plane's row direction.
  const [a, b] = drawn.points;
  expect(Math.abs(b[0] - a[0])).toBeGreaterThan(5);
  expect(Math.abs(b[1] - a[1])).toBeLessThan(0.01);

  await page.evaluate(() => DV.viewportGrid.controllers[0].setMprView("sagittal"));
  await expect(label).toHaveCount(0);
  await page.evaluate(() => DV.viewportGrid.controllers[0].setMprView("coronal"));
  await expect(label).toHaveText(/\d (mm|cm)/);
});

test("two axial series 40 degrees apart fuse", async ({ page }, testInfo) => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const dir = testInfo.outputPath("tilted");
  for (const file of F.tiltedPair(await F.loadWasm())) {
    fs.mkdirSync(path.dirname(path.join(dir, file.name)), { recursive: true });
    fs.writeFileSync(path.join(dir, file.name), file.bytes);
  }
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, dir);
  await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  const mode = () => page.evaluate(() => DV.viewportGrid.activeController._currentDisplayMode);
  await expect.poll(mode, { timeout: 30000 }).toBe("client");
  const fused = await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    const [candidate] = DV.PaneFusion.candidates(DV.viewportGrid, c);
    const { refusal, studyEntry, seriesInfo } = candidate;
    return { refusal, started: !refusal && (await DV.PaneFusion.for(c).startOverlay(studyEntry, seriesInfo)) };
  });
  expect(fused).toEqual({ refusal: null, started: true });
  const state = () => page.evaluate(() => DV.PaneFusion.for(DV.viewportGrid.activeController).overlay.state);
  await expect.poll(state, { timeout: 30000 }).toBe("ready");
});
