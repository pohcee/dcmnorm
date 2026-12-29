const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, opfsStudy, startOnOpfs, opfsFiles, readStored } = require("./write-helpers");

// Marks on all frames of a clip (measurements.js record.allFrames): drawn while it plays, there on every frame, saved as a
// reference to the whole image and on every frame again when the study is reopened.

const FOLDER = "clip";
let tmp;
test.beforeAll(async () => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-all-frames-"));
  fs.mkdirSync(path.join(tmp, FOLDER));
  fs.writeFileSync(path.join(tmp, FOLDER, "clip.dcm"), F.perFrameWindows(await F.loadWasm(), { frames: 30, windows: false }).bytes);
});
test.afterAll(() => tmp && fs.rmSync(tmp, { recursive: true, force: true }));

const shown = (page) => expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", /./, { timeout: 30000 });
async function openClip(page) {
  await initPage(page);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, FOLDER, path.join(tmp, FOLDER));
  await startOnOpfs(page, FOLDER);
  await shown(page);
}
const at = async (page, x, y) => {
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  return [box.x + box.width * x, box.y + box.height * y];
};
async function drag(page, ...points) {
  await page.mouse.move(...(await at(page, ...points[0])));
  await page.mouse.down();
  for (const p of points.slice(1)) await page.mouse.move(...(await at(page, ...p)), { steps: 6 });
  await page.mouse.up();
}
const pane = (page) =>
  page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    return { playing: !!c.playbackTimer, frame: c.selectedFrameIndex, groups: c.measureOverlay.groups.length };
  });
const marks = (page) =>
  page.evaluate(() => DV.studyStore.getMeasurementStore().list().map((r) => ({ type: r.type, ...(r.allFrames ? { allFrames: true } : { frame: r.frameIndex + 1 }), stats: !!r.stats })));
const use = (page, tool) => page.evaluate((t) => DV.viewportGrid.activeController.setViewerToolMode(`measure-${t}`), tool);
const toFrame = (page, k) =>
  page.evaluate(async (frame) => {
    const c = DV.viewportGrid.activeController;
    c.selectedFrameIndex = frame;
    await c.renderCurrentSeriesImage();
  }, k);
const play = async (page) => {
  await page.locator("#btn-multiframe-play").click();
  await expect.poll(async () => (await pane(page)).frame, { timeout: 15000 }).toBeGreaterThan(1);
};
async function openPanel(page) {
  await page.locator("#btn-tool-measure-toggle").click();
  await expect(page.locator("#measure-tool-panel")).toBeVisible();
}

test("with all frames on, an arrow, a region and a text are drawn while the clip plays, and are on every frame", async ({ page }) => {
  await openClip(page);
  await openPanel(page);
  const choice = page.locator("[data-measure-all-frames]");
  await expect(choice).toHaveAttribute("aria-pressed", "false");
  await choice.click();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
  await play(page);
  await use(page, "arrow");
  await drag(page, [0.3, 0.45], [0.4, 0.55]);
  await use(page, "freehand");
  await drag(page, [0.5, 0.45], [0.6, 0.45], [0.6, 0.55], [0.5, 0.55]);
  await use(page, "text");
  await page.mouse.click(...(await at(page, 0.7, 0.5)));
  const from = (await pane(page)).frame;
  await expect.poll(async () => (await pane(page)).frame).not.toBe(from); // the field is open over a clip that goes on
  await page.keyboard.type("here");
  await page.keyboard.press("Enter");
  expect((await pane(page)).playing).toBe(true);
  expect(await marks(page)).toEqual([
    { type: "arrow", allFrames: true, stats: false },
    { type: "freehand", allFrames: true, stats: false },
    { type: "text", allFrames: true, stats: false },
  ]);
  // One is moved without stopping it too.
  const before = await page.evaluate(() => DV.studyStore.getMeasurementStore().list()[0].points);
  await use(page, "arrow");
  await drag(page, [0.35, 0.5], [0.38, 0.6]);
  expect((await pane(page)).playing).toBe(true);
  expect(await page.evaluate(() => DV.studyStore.getMeasurementStore().list()[0].points)).not.toEqual(before);
  expect(await marks(page)).toHaveLength(3);
  await page.locator("#btn-multiframe-play").click();
  for (const k of [0, 13, 29]) {
    await toFrame(page, k);
    expect(await pane(page)).toMatchObject({ frame: k, groups: 3 });
  }
  await expect(page.locator("#measure-list .measure-list-row").first()).toContainText("all frames");
});

test("a length stops the clip all the same, and a mark does when all frames is off", async ({ page }) => {
  await openClip(page);
  await play(page);
  await use(page, "arrow");
  await drag(page, [0.3, 0.45], [0.4, 0.55]);
  const { playing, frame } = await pane(page);
  expect(playing).toBe(false);
  await page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.setAllFrames(true));
  await play(page);
  await use(page, "length");
  await drag(page, [0.5, 0.45], [0.6, 0.55]);
  const held = await pane(page);
  expect(held.playing).toBe(false);
  expect(await marks(page)).toMatchObject([{ type: "arrow", frame: frame + 1 }, { type: "length", frame: held.frame + 1 }]);
});

test("a mark of the list is put on all frames, and back on the one that is shown", async ({ page }) => {
  await openClip(page);
  await openPanel(page);
  await toFrame(page, 4);
  await use(page, "rect");
  await drag(page, [0.4, 0.45], [0.5, 0.55]);
  await use(page, "length");
  await drag(page, [0.2, 0.45], [0.3, 0.55]);
  const every = page.locator("[data-measure-frames]");
  await expect(every).toHaveCount(1); // the length has none
  await every.click();
  await expect(every).toHaveAttribute("aria-pressed", "true");
  await toFrame(page, 9);
  expect(await marks(page)).toMatchObject([{ type: "rect", allFrames: true }, { type: "length", frame: 5 }]);
  expect((await pane(page)).groups).toBe(1);
  await every.click();
  await expect.poll(async () => (await marks(page))[0]).toMatchObject({ type: "rect", frame: 10, stats: true });
});

test("saved as a reference to the whole image, and on every frame again when the study is reopened", async ({ page }) => {
  await openClip(page);
  await page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.setAllFrames(true));
  await toFrame(page, 6);
  await use(page, "ellipse");
  await drag(page, [0.4, 0.45], [0.5, 0.55]);
  await use(page, "length");
  await drag(page, [0.2, 0.45], [0.3, 0.55]);
  await page.locator("#dv-btn-save").click();
  await expect(page.locator("#status-text")).toContainText("Saved 2 objects"); // the presentation state and the measurement report
  const files = await Promise.all((await opfsFiles(page, FOLDER)).map((file) => readStored(page, FOLDER, file)));
  const stored = files.find((json) => json["00080060"].Value[0] === "PR");
  const frameOf = (ref) => (ref["00081160"] ? [].concat(ref["00081160"].Value).map(Number) : null);
  expect(stored["00700001"].Value.map((a) => frameOf(a["00081140"].Value[0]))).toEqual([null, [7]]);
  expect(frameOf(stored["00081115"].Value[0]["00081140"].Value[0])).toBe(null);

  await page.reload();
  await page.waitForFunction(() => !!window.DcmnormViewer);
  await startOnOpfs(page, FOLDER);
  await expect.poll(() => marks(page)).toMatchObject([{ type: "ellipse", allFrames: true }, { type: "length", frame: 7 }]);
  await expect(page.locator("#dv-save-badge")).toHaveText("");
  await shown(page);
  for (const [k, groups] of [[0, 1], [6, 2], [20, 1]]) {
    await toFrame(page, k);
    expect(await pane(page)).toMatchObject({ frame: k, groups });
  }
});
