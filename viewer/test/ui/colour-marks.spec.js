const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, opfsStudy, startOnOpfs, opfsFiles, readStored } = require("./write-helpers");

// Marks on a colour ultrasound clip, saved as a Color Softcopy Presentation State (src/core/objects/gsps.js) and editable again
// when the study is reopened.

const FOLDER = "us";
const COLOR_PS = "1.2.840.10008.5.1.4.1.1.11.2";
let tmp;
test.beforeAll(async () => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-colour-marks-"));
  fs.mkdirSync(path.join(tmp, FOLDER));
  fs.writeFileSync(path.join(tmp, FOLDER, "clip.dcm"), F.colourClip(await F.loadWasm(), { frames: 20, ts: "1.2.840.10008.1.2.4.50" }).bytes);
});
test.afterAll(() => tmp && fs.rmSync(tmp, { recursive: true, force: true }));

const shown = (page) => expect(page.locator(".viewport-pane.active")).toHaveAttribute("data-picture", /./, { timeout: 30000 });
const marks = (page) =>
  page.evaluate(() => DV.studyStore.getMeasurementStore().list().map((r) => ({ type: r.type, text: r.text, on: r.allFrames ? "all" : r.frameIndex + 1, saved: !!r.gsps, own: !r.readOnly })));
const groupsAt = (page, k) =>
  page.evaluate(async (frame) => {
    const c = DV.viewportGrid.activeController;
    c.selectedFrameIndex = frame;
    await c.renderCurrentSeriesImage();
    return c.measureOverlay.groups.length;
  }, k);
async function drag(page, tool, from, to) {
  await page.evaluate((t) => DV.viewportGrid.activeController.setViewerToolMode(`measure-${t}`), tool);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  const at = ([x, y]) => [box.x + box.width * x, box.y + box.height * y];
  await page.mouse.move(...at(from));
  await page.mouse.down();
  await page.mouse.move(...at(to), { steps: 5 });
  await page.mouse.up();
}
const save = async (page) => {
  await page.locator("#dv-btn-save").click();
  await expect(page.locator("#status-text")).toContainText("Saved 2 objects"); // the presentation state and the measurement report
  await expect(page.locator("#dv-save-badge")).toHaveText("");
};
const reopen = async (page) => {
  await page.reload();
  await page.waitForFunction(() => !!window.DcmnormViewer);
  await startOnOpfs(page, FOLDER);
  await shown(page);
};

test("marks on a colour clip are saved, one frame's and all frames', and are changed and deleted after it is reopened", async ({ page }) => {
  await initPage(page);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, FOLDER, path.join(tmp, FOLDER));
  await startOnOpfs(page, FOLDER);
  await shown(page);
  await groupsAt(page, 3);
  await drag(page, "length", [0.3, 0.3], [0.4, 0.4]);
  await page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.setAllFrames(true));
  await page.locator("#btn-multiframe-play").click();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.selectedFrameIndex)).not.toBe(3);
  await drag(page, "arrow", [0.55, 0.6], [0.65, 0.7]);
  expect(await page.evaluate(() => !!DV.viewportGrid.activeController.playbackTimer)).toBe(true);
  await page.locator("#btn-multiframe-play").click();
  await save(page);

  const files = await Promise.all((await opfsFiles(page, FOLDER)).map((file) => readStored(page, FOLDER, file)));
  const stored = files.find((json) => json["00080060"].Value[0] === "PR");
  expect(stored["00080016"].Value[0]).toBe(COLOR_PS);
  const frames = stored["00700001"].Value.map((a) => a["00081140"].Value[0]["00081160"]).map((e) => (e ? [].concat(e.Value).map(Number) : null));
  expect(frames).toEqual([[4], null]);

  await reopen(page);
  await expect.poll(() => marks(page)).toEqual([
    { type: "length", text: "", on: 4, saved: true, own: true },
    { type: "arrow", text: "", on: "all", saved: true, own: true },
  ]);
  await expect(page.locator("#dv-save-badge")).toHaveText("");
  expect([await groupsAt(page, 3), await groupsAt(page, 12)]).toEqual([2, 1]);

  // One is changed and the other deleted: the saved object is replaced.
  await page.evaluate(() => {
    const store = DV.studyStore.getMeasurementStore();
    const [length, arrow] = store.list();
    store.update(length.id, { points: [[5, 5], [50, 50]] });
    store.remove(arrow.id);
  });
  await save(page);
  await reopen(page);
  await expect.poll(() => marks(page)).toEqual([{ type: "length", text: "", on: 4, saved: true, own: true }]);
  expect(await page.evaluate(() => DV.studyStore.getMeasurementStore().list()[0].points)).toEqual([[5, 5], [50, 50]]);
});
