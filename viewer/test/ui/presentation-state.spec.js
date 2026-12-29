const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, opfsStudy, startOnOpfs } = require("./write-helpers");

// Presentation states as some vendors write them: no Referenced Series Sequence, a window for each image, and empty sequences
// for marks and displayed areas (src/viewer/study-store.js presentationStateSeriesRefs).

const el = (tag, vr, value) => ({ tag, vr, value });
const CT = "1.2.840.10008.5.1.4.1.1.2";
const PR = "1.2.840.10008.5.1.4.1.1.11.1";

// Two series of three images, and a state for each of `states`: {sops, ofClass}, its images and what class they are said to be.
async function open(page, states) {
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  const stacks = [1, 2].map((series) => F.gridStack(wasm, { series }).slice(0, 3));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-pr-"));
  const folder = path.join(dir, "states");
  fs.mkdirSync(folder);
  for (const { name, bytes } of stacks.flat()) fs.writeFileSync(path.join(folder, name), bytes);
  states(stacks.map((stack) => stack.map(({ sop }) => sop))).forEach(({ sops, ofClass = CT }, i) => {
    const dataset = [
      el(0x00080016, "UI", PR), el(0x00080018, "UI", `${F.STUDY_GRID}.900.${i + 1}`), el(0x00080020, "DA", "20261206"), el(0x00080060, "CS", "PR"), el(0x0008103e, "LO", "Windows"),
      el(0x00100010, "PN", "SYNTHETIC^ALPHA"), el(0x00100020, "LO", "SYN-A"),
      el(0x0020000d, "UI", F.STUDY_GRID), el(0x0020000e, "UI", `${F.STUDY_GRID}.900`), el(0x00200011, "IS", "900"), el(0x00200013, "IS", String(i + 1)),
      el(0x00283110, "SQ", sops.map((sop, n) => [
        el(0x00081140, "SQ", [[el(0x00081150, "UI", ofClass), el(0x00081155, "UI", sop), el(0x00081160, "IS", "0")]]),
        el(0x00281050, "DS", String(100 + n)), el(0x00281051, "DS", String(200 + n)),
      ])),
      el(0x00700001, "SQ", []), el(0x0070005a, "SQ", []), el(0x00700080, "CS", "WINDOWS"),
    ];
    fs.writeFileSync(path.join(folder, `PR${i + 1}.dcm`), wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset }, {}));
  });
  await initPage(page);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, "states", folder);
  fs.rmSync(dir, { recursive: true, force: true });
  await startOnOpfs(page, "states");
  await page.locator(".thumb-item", { hasText: "Windows" }).first().click();
}

const pane = (page) => page.evaluate(() => {
  const c = DV.viewportGrid.controllers[0];
  const image = c.getSelectedImageInstance();
  return image && [image.sopInstanceUID, Number(c.currentWindowCenter), Number(c.currentWindowWidth)];
});

test("a state that names its images only with their windows shows each at its own, series by series", async ({ page }) => {
  let all;
  await open(page, ([a, b]) => { all = [...b, ...a]; return [{ sops: all }]; });
  await expect(page.locator(".hud-subtitle").first()).toContainText("Presentation State");
  await expect(page.locator(".hud-subtitle").first()).toContainText("1/6");
  await expect(page.locator(".viewer-kos-caption").first()).toHaveText("Window settings only, no marks");
  const inOrder = [3, 4, 5, 0, 1, 2]; // of `all`: the first series' images come first
  for (const [at, n] of inOrder.entries()) {
    if (at) await page.evaluate(() => DV.viewportGrid.controllers[0].navigateSeriesImages(1));
    await expect.poll(() => pane(page)).toEqual([all[n], 100 + n, 200 + n]);
  }
});

test("a state that can't be shown says why", async ({ page }) => {
  await open(page, () => [{ sops: ["1.2.3.4.5"] }]);
  await expect(page.locator(".viewer-placeholder").first()).toHaveText("Presentation State references image(s) not available in this study.");
  await expect(page.locator(".viewer-placeholder").first()).toBeVisible();
});

test("a state of other states says so", async ({ page }) => {
  await open(page, () => [{ sops: ["1.2.3.4.5"], ofClass: PR }]);
  await expect(page.locator(".viewer-placeholder").first()).toHaveText("This presentation state refers only to other presentation states, not to images.");
  await expect(page.locator(".viewer-placeholder").first()).toBeVisible();
});
