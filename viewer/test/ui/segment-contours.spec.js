// RT Structure Sets in the viewer (src/viewer/segmentation-contours.js): drawn on the images from their own points, in MPR and 3D from what is inside
// them, turned into masks and back, and saved.
const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { openRow } = require("./list-helpers");
const { addBall, c, masks, open, openBall, openFresh, pane, saveAs, read, settle, view } = require("./segment-helpers");
const { openFiles } = require("./write-helpers");

test.beforeEach(() => test.slow());

const ballFiles = (testInfo) => fs.readdirSync(testInfo.outputDir).filter((f) => /^ball\d+\.dcm$/.test(f)).map((f) => testInfo.outputPath(f));
const inside = (S, test) => S.BALL.z.flatMap((_, k) => Array.from({ length: S.BALL.rows * S.BALL.columns }, (_, i) => [k, i % S.BALL.columns, Math.floor(i / S.BALL.columns)])).filter(([k, x, y]) => test(S.ballPoint(k, x, y), k)).map((p) => p.join("/")).sort();
// Image `k` of the ball in the pane.
async function show(page, k) {
  await c(page, (c, end) => {
    while (c.stepImageSelection(-1));
    while (!c.getSelectedImageInstance().sopInstanceUID.endsWith(end) && c.stepImageSelection(1));
  }, `.2.${k + 1}`);
  await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid.activeController; return c._drawnKey === c._frameKey(c.getSelectedImageInstance(), 0); })).toBe(true);
  await settle(page);
}
// The colours of the segments' canvas at patient positions: "r,g,b,a" each.
const colours = (page, points) => page.evaluate((points) => {
  const c = DV.viewportGrid.activeController;
  const canvas = c.$root.find(".viewer-seg-canvas")[0];
  const ctx = c.measureOverlay.context();
  const scale = canvas.width / c.$root.find(".viewport-area")[0].clientWidth;
  const inst = c.getSelectedImageInstance();
  const g = DV.segmentationImageOf(inst.sopInstanceUID, 0, ctx.metadata).geometry;
  return points.map((p) => {
    const { x, y } = DVSegmentationModel.imagePoint(g, p);
    const s = ctx.projection.toScreen([x, y]);
    const [r, g2, b, a] = canvas.getContext("2d").getImageData(Math.round(s[0] * scale), Math.round(s[1] * scale), 1, 1).data;
    return a >= 128 ? [r, g2, b, 255].join() : "0,0,0,0"; // where a fill meets its line some of the pixel is left
  });
}, points);

test("contours lie on the images at their own points, and their inside is in MPR and has a size", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { structures: true });
  await read(page);
  await page.evaluate(() => DV.segmentations.setStyle({ mode: "both", width: 1, opacity: 1 }));
  for (const k of [6, 15, 20]) {
    await show(page, k);
    const { middle, radius } = S.structures.circle(k);
    const on = (r, i) => middle.map((v, j) => v + r * (Math.cos(i) * S.BALL.row[j] + Math.sin(i) * S.BALL.column[j]));
    const angles = Array.from({ length: 24 }, (_, i) => (2 * Math.PI * (i + 0.5)) / 24);
    // A third of a pixel to each side of the circle, which no edge of pixels follows.
    expect(await colours(page, angles.map((a) => on(radius - 0.45, a))), `just inside, slice ${k}`).toEqual(angles.map(() => "255,0,0,255"));
    expect(await colours(page, angles.map((a) => on(radius + 0.45, a))), `just outside, slice ${k}`).toEqual(angles.map(() => "0,0,0,0"));
    if (radius < 14) continue;
    expect(await colours(page, [9, 11.7, 6.3].map((r) => on(r, 1))), "the ring").toEqual(Array(3).fill("0,0,255,255"));
    expect(await colours(page, [5.7, 12.3, 0].map((r) => on(r, 1))), "its hole").toEqual(Array(3).fill("255,0,0,255"));
  }
  await show(page, 15);
  const at = (x, y) => S.ballPoint(15, x, y);
  expect(await colours(page, [at(12, 5), at(20, 9), at(8, 60), at(12, 9)]), "an open line and a point, with nothing inside").toEqual(["0,255,0,255", "0,255,0,255", "0,255,0,255", "0,0,0,0"]);
  await page.getByRole("tab", { name: "Segments" }).click();
  const list = page.locator("#segments-list");
  await expect(list.locator(".seg-title")).toHaveText("Plan contours");
  await expect(list.locator(".seg-note").first()).toContainText("PLANNER PAT");
  await expect(list.locator(".seg-note").first()).toContainText("contours");
  await expect(list.locator(".seg-row").first().locator(".seg-size")).toHaveText(/mL$/);
  await expect(list.getByRole("button", { name: "Show as plain frames" })).toHaveCount(0);
  await list.getByRole("button", { name: "Hide Ball" }).click();
  const { middle } = S.structures.circle(15);
  expect(await colours(page, [middle])).toEqual(["0,0,0,0"]);
  await list.getByRole("button", { name: "Show Ball" }).click();

  // On a plane across the slices: as many mm² as the ball has there.
  await view(page, "sagittal");
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.BALL.centre);
  await page.evaluate(() => {
    const [record] = DV.segmentations.all();
    DV.segmentations.setStyle({ mode: "fill", opacity: 1 });
    for (const s of record.model.segments.slice(1)) DV.segmentations.setVisible({ segmentation: record.id, segment: s.uid }, false);
  });
  await settle(page);
  const mm2 = await page.evaluate(() => {
    const { gpuRenderer, spacingMm } = DV.viewportGrid.activeController.mprController;
    const from = gpuRenderer.canvas;
    const canvas = Object.assign(document.createElement("canvas"), { width: from.width, height: from.height });
    const ctx = canvas.getContext("2d");
    ctx.drawImage(from, 0, 0);
    const { data } = ctx.getImageData(0, 0, from.width, from.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] > 250 && data[i + 1] < 5 && data[i + 2] < 5) n += 1;
    return n * (spacingMm * (DV.viewportGrid.activeController.getViewportSize().width / from.width)) ** 2;
  });
  expect(Math.abs(mm2 / (Math.PI * S.BALL.radius ** 2) - 1), `${mm2}`).toBeLessThan(0.04);
});

test("a click on the structure set shows it on its images; without them it says so, and is there once they come", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { structures: true });
  await openRow(page, { kind: "segmentation" });
  await expect(page.locator("#status-text")).toHaveText("Plan contours is shown on its images");
  expect(await c(page, (c) => c.selectedSeries.seriesInstanceUID)).toBe(S.BALL.series);
  const metadata = await page.evaluate(() => DV.studyStore.getEntry(DV.getStudyUid()).metadata);
  await page.goto("about:blank");
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [testInfo.outputPath("structures.dcm")]);
  const one = () => page.evaluate(async () => {
    const [record] = window.DV && DV.segmentations && DV.studyStore ? DV.segmentations.records(DV.getStudyUid()) : [];
    return record ? (await DV.segmentations.describe(record)).problem || record.state : "";
  });
  await expect.poll(one).toBe("The images it belongs to are not in this study");
  // The images come: the source's next answer has them.
  await page.evaluate(async (metadata) => {
    const { source } = DV.studyStore;
    const was = source.wsRequest;
    source.wsRequest = function (action, ...rest) {
      return action === "studies.metadata" ? Promise.resolve({ metadata }) : was.call(this, action, ...rest);
    };
    await DV.studyStore.reloadStudyMetadata(DV.getStudyUid());
  }, metadata);
  await expect.poll(one).toBe("ready");
});

test("contours to a mask: a copy is drawn on and saved as contours, or as a segmentation, with the same pixels", async ({ page }, testInfo) => {
  await page.addInitScript(() => { try { localStorage.setItem("dv-identity-name", "Ana"); } catch { /* about:blank */ } });
  const S = await openBall(page, testInfo, { structures: true });
  await read(page);
  const before = await masks(page);
  const at = (p, k) => (S.structures.circle(k) ? Math.hypot(...p.map((v, i) => v - S.structures.circle(k).middle[i])) : Infinity);
  // The lines are of 180 points: of a pixel's center on the circle they don't tell.
  const edges = new Set(inside(S, (p, k) => S.structures.circle(k) && [S.structures.circle(k).radius, 12, 6].some((r) => Math.abs(at(p, k) - r) < 0.01)));
  const clear = (list) => list.filter((key) => !edges.has(key));
  expect(clear(before.Ball)).toEqual(clear(inside(S, (p) => S.inBall(p))));
  expect(clear(before.Ring)).toEqual(clear(inside(S, (p, k) => S.structures.circle(k) && S.structures.circle(k).radius >= 14 && at(p, k) < 12 && at(p, k) > 6)));
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.getByRole("button", { name: "Edit a copy" }).click();
  const format = page.getByLabel("Saved as");
  await expect(format).toHaveValue("rtstruct");
  await show(page, 15);
  await page.keyboard.press("b");
  await page.evaluate(() => DV.segmentationEditor.setTool({ size: 0.15 }));
  const box = await pane(page).locator(".viewport-area").boundingBox();
  await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await settle(page);
  const own = () => page.evaluate(() => DV.segmentations.all().filter((r) => r.isOwn).map((r) => r.id));
  expect(await own()).toHaveLength(1);
  const first = await masks(page); // the copy comes last, and has the names
  expect(first.Ball.length).toBeGreaterThan(before.Ball.length + 5);
  // The ring lies in the ball: a stroke of the ball over it takes nothing from it, as nobody chose otherwise.
  const middle = await page.evaluate((p) => { const c = DV.viewportGrid.activeController; const [x, y] = c.measureOverlay.context().projection.toScreen(p); return [x, y]; }, [40, 36]);
  await page.mouse.click(box.x + middle[0], box.y + middle[1]);
  await settle(page);
  const drawn = await masks(page);
  expect(drawn.Ring).toEqual(first.Ring);
  const contours = await saveAs(page, testInfo, "saved0.dcm");
  await format.selectOption("binary");
  const mask = await saveAs(page, testInfo, "saved1.dcm");
  const { Marks, ...solid } = drawn; // eslint-disable-line no-unused-vars
  expect(await openFresh(page, [...ballFiles(testInfo), contours])).toEqual({ kinds: ["rtstruct"], masks: { ...solid, Marks: [] } });
  expect(await openFresh(page, [...ballFiles(testInfo), mask])).toEqual({ kinds: ["binary"], masks: { ...solid, Marks: [] } });
  // The later one took the place of the first, though it is of another kind.
  expect((await openFresh(page, [...ballFiles(testInfo), contours, mask])).kinds).toEqual(["binary"]);
});

test("a structure set with only a point: it is shown on its image, says what it has, and a copy can be drawn on", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { structures: { only: ({ type }) => type === "POINT" } });
  await read(page);
  await page.getByRole("tab", { name: "Segments" }).click();
  const list = page.locator("#segments-list");
  await expect(list.locator(".seg-row", { hasText: "Marks" })).toContainText("lines or points");
  await expect(list.locator(".seg-row", { hasText: "Ball" })).toContainText("empty");
  await show(page, 3);
  await list.getByRole("button", { name: "Ball" }).last().click();
  await expect(page.locator("#viewer")).toContainText("There is nothing in Ball yet");
  await list.locator(".seg-row", { hasText: "Marks" }).locator(".seg-name").click();
  await expect.poll(() => c(page, (c) => c.getSelectedImageInstance().sopInstanceUID.split(".").pop())).toBe("16");
  await page.getByRole("button", { name: "Edit a copy" }).click();
  await list.locator(".seg-group").last().locator(".seg-row", { hasText: "Marks" }).locator(".seg-name").click();
  await page.keyboard.press("b");
  const box = await pane(page).locator(".viewport-area").boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(async () => Object.values(await masks(page)).some((m) => m.length > 0)).toBe(true);
});

test("a mask that was drawn is saved as contours; an X-ray can't be", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("dv-identity-name", "Ana"));
  const S = await openBall(page, testInfo);
  await addBall(page, S, { parts: true });
  await page.evaluate(() => DV.segmentationEditor.setEncoding(DV.segmentations.all()[0].id, "rtstruct"));
  const before = await masks(page);
  const file = await saveAs(page, testInfo, "saved0.dcm");
  expect(await openFresh(page, [...ballFiles(testInfo), file])).toEqual({ kinds: ["rtstruct"], masks: before });
  // The same bytes from code.
  const { id, size } = await page.evaluate(async (bytes) => {
    const api = DV.viewerExtensions.segmentations;
    const id = await api.importObject(Uint8Array.from(bytes));
    return { id, size: api.list().find((s) => s.id === id).segments.length };
  }, [...fs.readFileSync(file)]);
  expect(id).toBeTruthy();
  expect(size).toBe(2);
});

test("contours aren't offered for images without a place in the patient", async ({ page }, testInfo) => {
  await open(page, testInfo, "dx", []);
  await page.keyboard.press("b");
  await pane(page).locator(".viewport-area").click();
  await page.getByRole("tab", { name: "Segments" }).click();
  const option = page.getByLabel("Saved as").locator('option[value="rtstruct"]');
  await expect(option).toHaveAttribute("disabled", "");
  await expect(option).toHaveAttribute("title", "Contours need images with a place in the patient");
});

for (const [what, options, said] of [
  ["over a series with several images at one place", { structures: true, twice: true }, "Its images are of a series with several at one place, as a 4D scan has: contours aren't shown on those"],
  ["of another frame of reference than the images that they name", { structures: { frame: "1.2.826.0.1.3680043.10.1561.90.9" } }, "The images that it names are in another frame of reference: its contours aren't shown on them"],
]) {
  test(`contours ${what} aren't shown, and the tab says why`, async ({ page }, testInfo) => {
    await openBall(page, testInfo, options);
    await page.getByRole("tab", { name: "Segments" }).click();
    await expect(page.locator("#segments-list [role=status]")).toHaveText(said);
    expect(await page.evaluate(() => DV.segmentations.all().map((r) => [r.state, !!r.model]))).toEqual([["failed", false]]);
  });
}
