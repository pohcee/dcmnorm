// Segments that were drawn, saved and opened again (src/viewer/segmentation-part.js, src/core/objects/seg.js), and their draft over a reload of the
// page. The files are picked, so the page's sink is a download (docs/viewer.md "Saving").
const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { open, openBall, pane, read, settle } = require("./segment-helpers");
const { openFiles } = require("./write-helpers");

test.beforeEach(({ page }) => page.addInitScript(() => localStorage.setItem("dv-identity-name", "Ana")));

// A stroke through these points of the pane, in shares of it from its middle.
async function stroke(page, points) {
  const box = await pane(page).locator(".viewport-area").boundingBox();
  const side = Math.min(box.width, box.height);
  for (const [i, [x, y]] of points.entries()) {
    await page.mouse.move(box.x + box.width / 2 + x * side, box.y + box.height / 2 + y * side);
    if (!i) await page.mouse.down();
  }
  await page.mouse.up();
  await settle(page);
}

// Every segmentation: [{own, title, segments: {name: {"<sop's last part>/<frame>": how many pixels, and which}}}]
const masks = (page) => page.evaluate(async () => {
  const api = DV.viewerExtensions.segmentations;
  const out = [];
  for (const one of api.list()) {
    const segments = {};
    for (const s of one.segments) {
      const { planes } = await api.mask({ segmentation: one.id, segment: s.uid });
      segments[s.name] = Object.fromEntries(planes.map((p) => [`${p.on.sop.split(".").pop()}/${p.on.frame}`, [...p.data].flatMap((v, i) => (v ? [i] : [])).join()]));
    }
    out.push({ own: !!DV.segmentations.record(one.id).isOwn, segments });
  }
  return out;
});
const readMasks = async (page) => {
  await read(page);
  return masks(page);
};
const unsaved = (page) => page.evaluate(() => DVStudySave.state().dirty.segmentations);

async function save(page, testInfo, name) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#dv-btn-save").click()]);
  const file = testInfo.outputPath(name);
  await download.saveAs(file);
  await expect.poll(() => unsaved(page)).toBe(0);
  return file;
}

async function reopen(page, testInfo, more = []) {
  const sources = fs.readdirSync(testInfo.outputDir).filter((f) => /\d+\.dcm$/.test(f) && !f.startsWith("saved")).map((f) => testInfo.outputPath(f));
  await page.evaluate(() => DVStudySave.drafted());
  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
  await openFiles(page, [...sources, ...more]);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await read(page);
}

for (const kind of ["ct", "dx", "us", "color"]) {
  test(`segments are saved as a DICOM object and read back as they were: ${kind}`, async ({ page }, testInfo) => {
    await open(page, testInfo, kind, []);
    await page.keyboard.press("b");
    await stroke(page, [[-0.2, -0.1], [0.1, -0.1], [0.1, 0.1]]);
    await expect.poll(() => unsaved(page)).toBe(1);
    await expect(page.locator("#dv-save-badge")).toHaveText("1");
    const [{ segments: drawn }] = await masks(page);
    expect(Object.keys(drawn["Segment 1"])).toHaveLength(1);
    const first = await save(page, testInfo, "saved1.dcm");
    expect((await masks(page)).map((m) => m.own), "the study's copy isn't beside it").toEqual([true]);

    await reopen(page, testInfo, [first]);
    await expect.poll(() => readMasks(page)).toEqual([{ own: false, segments: drawn }]);
    await page.getByRole("tab", { name: "Segments" }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect.poll(async () => (await masks(page)).map((m) => m.own)).toEqual([true]);
    expect(await unsaved(page), "nothing was changed yet").toBe(0);
    await page.keyboard.press("b");
    await stroke(page, [[0, 0.2], [0.05, 0.25]]);
    const [{ segments: changed }] = await masks(page);
    expect(changed).not.toEqual(drawn);
    const second = await save(page, testInfo, "saved2.dcm");

    await reopen(page, testInfo, [first, second]);
    await expect.poll(() => readMasks(page), "the later one took the place of the first").toEqual([{ own: false, segments: changed }]);
  });
}

test("an unsaved segmentation is there again after the page was loaded again, and Undo has nothing of it", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  await page.keyboard.press("b");
  await stroke(page, [[-0.2, -0.1], [0.1, -0.1]]);
  await stroke(page, [[-0.1, 0.1], [0.1, 0.1]]);
  const before = await masks(page);
  await reopen(page, testInfo);
  await expect.poll(() => masks(page)).toEqual(before);
  expect(await unsaved(page)).toBe(1);
  expect(await page.evaluate(() => DV.segmentationEditor.canUndo)).toBe(false);
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect(page.locator(".seg-group .seg-note").first()).toContainText("Not saved");
  await page.getByRole("button", { name: "Delete all" }).click();
  await reopen(page, testInfo);
  expect(await masks(page)).toEqual([]);
});

test("two windows with one draft: what one draws on is in the other's draft, and neither loses its own", async ({ page, context }, testInfo) => {
  await open(page, testInfo, "ct", []);
  await page.keyboard.press("b");
  await stroke(page, [[-0.2, -0.1], [0.1, -0.1]]);
  await page.evaluate(() => DVStudySave.drafted());
  const [start] = await masks(page);
  const other = await context.newPage();
  await open(other, testInfo, "ct", []);
  await expect.poll(() => masks(other)).toEqual([start]);
  // Both go on from the same version.
  await other.keyboard.press("b");
  await stroke(other, [[-0.1, 0.1], [0.1, 0.1]]);
  await other.evaluate(() => DVStudySave.drafted());
  const [theirs] = await masks(other);
  await other.close();
  await page.bringToFront();
  await stroke(page, [[0, 0.2], [0.05, 0.25]]);
  const [mine] = await masks(page);
  await reopen(page, testInfo);
  await expect.poll(async () => (await masks(page)).length).toBe(2);
  const both = (await masks(page)).map((m) => JSON.stringify(m)).sort();
  expect(both).toEqual([mine, theirs].map((m) => JSON.stringify(m)).sort());
});

test("a sink without `seg` says so in the tab, and the segments can be downloaded", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    const has = Set.prototype.has;
    window.__noSeg = () => { const { capabilities } = DcmnormViewer.sink(); capabilities.has = (name) => name !== "seg" && has.call(capabilities, name); };
  });
  await open(page, testInfo, "ct", []);
  await page.evaluate(() => window.__noSeg());
  await page.keyboard.press("b");
  await stroke(page, [[-0.2, -0.1], [0.1, -0.1]]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect(page.locator(".seg-group .seg-note").first()).toContainText("Not saved: this storage takes no segmentations");
  await page.locator("#dv-btn-save").click();
  await expect(page.locator("#status-text")).toContainText("1 segmentation not saved (this storage takes no segmentations)");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download", exact: true }).click()]);
  expect(download.suggestedFilename()).toMatch(/\.dcm$/);
  await expect.poll(() => unsaved(page)).toBe(0);
});

for (const [what, options] of [["names no image", { part: {} }], ["names another image than where it lies", { part: { names: 2 } }], ["names no image, over images that lie there twice", { part: {}, twice: true }]]) {
  test(`a file from elsewhere with frames of a part of the images, 0 and 1 for probabilities, which ${what}: shown, drawn on beside it, saved`, async ({ page }, testInfo) => {
    const S = await openBall(page, testInfo, options);
    await read(page);
    const wanted = S.BALL.z.flatMap((_, k) => Array.from({ length: S.BALL.rows * S.BALL.columns }, (_, i) => [k, i % S.BALL.columns, Math.floor(i / S.BALL.columns)])).filter(([k, x, y]) => S.inPart(k, x, y)).map((p) => p.join("/"));
    await page.getByRole("tab", { name: "Segments" }).click();
    await expect(page.locator("#segments-list")).toContainText("Its only values are 0 and 1 of 255");
    await page.locator("#segments-list .seg-name").click();
    const slice = () => page.evaluate((n) => (Number(DV.viewportGrid.activeController.getSelectedImageInstance().sopInstanceUID.split(".").pop()) - 1) % n, S.BALL.z.length);
    await expect.poll(slice).toBe(16); // where it is largest
    await page.getByRole("button", { name: "Edit a copy" }).click();
    const own = () => page.evaluate(({ rows, columns, n }) => {
      const { model } = DV.segmentations.all().find((r) => r.isOwn || DV.segmentations.all().length === 1);
      const out = [];
      model.grid.planes.forEach((plane, p) => {
        const mask = model.maskOf(model.segments[0].slot, p);
        if (mask) mask.forEach((v, i) => v && out.push([(Number(plane.sources[0].sop.split(".").pop()) - 1) % n, i % columns, Math.floor(i / columns)].join("/")));
      });
      return { size: [model.grid.planes[0].rows, model.grid.planes[0].columns].join() === [rows, columns].join(), out: out.sort() };
    }, { rows: S.BALL.rows, columns: S.BALL.columns, n: S.BALL.z.length });
    await expect.poll(own).toEqual({ size: true, out: [...wanted].sort() });
    await page.keyboard.press("b");
    await stroke(page, [[-0.35, -0.3], [-0.3, -0.3]]);
    const drawn = await own();
    expect(drawn.out.length).toBeGreaterThan(wanted.length);
    expect(wanted.every((key) => drawn.out.includes(key))).toBe(true);
    const saved = await save(page, testInfo, "saved.dcm");
    await reopen(page, testInfo, [saved]);
    await expect.poll(async () => {
      await read(page);
      return own();
    }).toEqual(drawn);
  });
}
