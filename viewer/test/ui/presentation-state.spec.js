const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openRow } = require("./list-helpers");
const { initPage, opfsStudy, startOnOpfs } = require("./write-helpers");

// Presentation states as some vendors write them: no Referenced Series Sequence, a window for each image, and empty sequences
// for marks and displayed areas (src/viewer/study-store.js presentationStateSeriesRefs).

const el = (tag, vr, value) => ({ tag, vr, value });
const CT = "1.2.840.10008.5.1.4.1.1.2";
const PR = "1.2.840.10008.5.1.4.1.1.11.1";

// Two series of three images, and a state for each of `states`: {sops, ofClass, area}, its images, what class they are said to be, and the part of them that is shown.
async function open(page, states) {
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  const stacks = [1, 2].map((series) => F.gridStack(wasm, { series }).slice(0, 3));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-pr-"));
  const folder = path.join(dir, "states");
  fs.mkdirSync(folder);
  for (const { name, bytes } of stacks.flat()) fs.writeFileSync(path.join(folder, name), bytes);
  states(stacks.map((stack) => stack.map(({ sop }) => sop))).forEach(({ sops, ofClass = CT, area = null }, i) => {
    const dataset = [
      el(0x00080016, "UI", PR), el(0x00080018, "UI", `${F.STUDY_GRID}.900.${i + 1}`), el(0x00080020, "DA", "20261206"), el(0x00080060, "CS", "PR"), el(0x0008103e, "LO", "Windows"),
      el(0x00100010, "PN", "SYNTHETIC^ALPHA"), el(0x00100020, "LO", "SYN-A"),
      el(0x0020000d, "UI", F.STUDY_GRID), el(0x0020000e, "UI", `${F.STUDY_GRID}.900`), el(0x00200011, "IS", "900"), el(0x00200013, "IS", String(i + 1)),
      el(0x00283110, "SQ", sops.map((sop, n) => [
        el(0x00081140, "SQ", [[el(0x00081150, "UI", ofClass), el(0x00081155, "UI", sop), el(0x00081160, "IS", "0")]]),
        el(0x00281050, "DS", String(100 + n)), el(0x00281051, "DS", String(200 + n)),
      ])),
      el(0x00700001, "SQ", []), el(0x0070005a, "SQ", area ? [[
        el(0x00700052, "SL", area.slice(0, 2)), el(0x00700053, "SL", area.slice(2)), el(0x00700100, "CS", "SCALE TO FIT"), el(0x00700101, "DS", "1\\1"),
      ]] : []), el(0x00700080, "CS", `WINDOWS_${i + 1}`), el(0x00700081, "LO", `Windows of reader ${i + 1}`),
    ];
    fs.writeFileSync(path.join(folder, `PR${i + 1}.dcm`), wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset }, {}));
  });
  await initPage(page);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, "states", folder);
  fs.rmSync(dir, { recursive: true, force: true });
  await startOnOpfs(page, "states");
  await openRow(page, { kind: "presentation-state" });
}

const pane = (page) => page.evaluate(() => {
  const c = DV.viewportGrid.controllers[0];
  const image = c.getSelectedImageInstance();
  return image && [image.sopInstanceUID, Number(c.currentWindowCenter), Number(c.currentWindowWidth)];
});

const icons = (page, kind = "presentation-state") => page.locator(`.hud-objects [data-object-kind="${kind}"]`).first();
const step = (page, by) => page.evaluate((n) => DV.viewportGrid.controllers[0].navigateSeriesImages(n), by);

test("a state that names its images only with their windows shows each at its own, over the whole series", async ({ page }) => {
  let all;
  await open(page, ([a, b]) => { all = [...b, ...a]; return [{ sops: all }]; });
  await expect(page.locator(".hud-subtitle").first()).toContainText("1/3");
  await expect(icons(page)).toHaveClass(/is-on/);
  for (const [at, n] of [3, 4, 5].entries()) { // of `all`: the first series' images
    if (at) await step(page, 1);
    await expect.poll(() => pane(page)).toEqual([all[n], 100 + n, 200 + n]);
  }
  // On to the next series, which it is of too.
  await page.evaluate(() => DV.viewportGrid.controllers[0].navigateSeries(1));
  await expect.poll(() => pane(page)).toEqual([all[0], 100, 200]);
  await expect(icons(page)).toHaveClass(/is-on/);
});

test("a state of some images leaves the others of the series there, and as they are", async ({ page }) => {
  let sops;
  await open(page, ([a]) => { sops = a; return [{ sops: [a[1]] }]; });
  await expect.poll(() => pane(page)).toEqual([sops[1], 100, 200]);
  await expect(page.locator(".hud-subtitle").first()).toContainText("2/3");
  await step(page, 1);
  await expect.poll(async () => (await pane(page))[0]).toBe(sops[2]);
  expect((await pane(page)).slice(1)).not.toEqual([100, 200]);
  await expect(page.locator(".hud-objects").first()).toBeHidden(); // it isn't of this one
  await step(page, -1);
  await expect.poll(() => pane(page)).toEqual([sops[1], 100, 200]);
});

test("an image that a state is of says so, on or off, and turns it on and off where it is", async ({ page }) => {
  let sops;
  await open(page, ([a]) => { sops = a; return [{ sops: [a[0], a[1]] }, { sops: [a[1]] }]; });
  await page.locator(".thumb-item").first().click();
  await step(page, 1);
  await expect.poll(async () => (await pane(page))[0]).toBe(sops[1]);
  await expect(icons(page)).not.toHaveClass(/is-on/);
  await expect(page.locator(".hud-objects").first().locator("small")).toHaveText("2");
  await expect(page.locator(".thumb-item").first().locator('.thumb-objects [data-object-kind="presentation-state"]')).toBeVisible();

  await page.locator(".hud-objects").first().click();
  const rows = page.locator(".vp-ctx-menu [role=menuitemcheckbox]");
  await expect(rows).toHaveCount(2);
  await rows.nth(1).click();
  await expect.poll(() => pane(page)).toEqual([sops[1], 100, 200]);
  await expect(icons(page)).toHaveClass(/is-on/);
  await expect(page.locator(".thumb-item").first().locator(".thumb-objects .is-on")).toBeVisible();

  await page.locator(".hud-objects").first().click();
  await expect(rows.nth(0)).toHaveAttribute("aria-checked", "false");
  await expect(rows.nth(1)).toHaveAttribute("aria-checked", "true");
  await expect(page.locator(".vp-ctx-note", { hasText: "Window settings only, no marks" })).toBeVisible();
  await rows.nth(0).click(); // the other one instead
  await expect.poll(() => pane(page)).toEqual([sops[1], 101, 201]);
  await page.locator(".hud-objects").first().click();
  await rows.nth(0).click();
  await expect(icons(page)).not.toHaveClass(/is-on/);
  await expect.poll(async () => (await pane(page))[0]).toBe(sops[1]);
  expect((await pane(page)).slice(1)).not.toEqual([101, 201]);
});

test("a state of two series has its displayed area in the second one too", async ({ page }) => {
  await open(page, ([a, b]) => [{ sops: [...a, ...b], area: [4, 4, 11, 11] }]);
  const zoom = () => page.evaluate(() => DV.viewportGrid.controllers[0].viewerImageState.zoom);
  await expect.poll(zoom).toBeGreaterThan(1.2);
  const first = await zoom();
  await page.evaluate(() => DV.viewportGrid.controllers[0].navigateSeries(1));
  await expect(page.locator(".hud-subtitle").first()).toContainText("1/3");
  await expect.poll(zoom).toBeCloseTo(first, 3);
});

test("a state whose header is corrected while it is on is shown as it is now, at the same image", async ({ page }) => {
  let sops;
  await open(page, ([a]) => { sops = a; return [{ sops: a }]; });
  await step(page, 1);
  await expect.poll(() => pane(page)).toEqual([sops[1], 101, 201]);
  await page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    const metadata = structuredClone(c.studyEntry.metadata);
    const change = (node) => {
      if (Array.isArray(node)) return node.forEach(change);
      if (!node || typeof node !== "object") return undefined;
      if (Array.isArray(node.SoftcopyVOILUTSequence)) node.SoftcopyVOILUTSequence.forEach((item, i) => { item.WindowCenter = String(150 + i); });
      return Object.values(node).forEach(change);
    };
    change(metadata);
    c.studyEntry.metadata = metadata;
    c.arrivalChanged(null);
  });
  await expect.poll(() => pane(page)).toEqual([sops[1], 151, 201]);
  await expect(icons(page)).toHaveClass(/is-on/);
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

test("a corner with the reader's own text keeps the icons, under it", async ({ page }) => {
  await open(page, ([first]) => [{ sops: first }]);
  await expect(icons(page)).toBeVisible();
  await page.evaluate(() => DV.viewerConfig.putSettings({ overlays: { version: 1, rules: [{ id: "own", corners: { tl: [[{ text: "Own text" }], [{ value: "patientId" }]] } }] } }));
  const line = page.locator(".viewport-hud-top-left .hud-line").last();
  await expect(line).toHaveText("SYN-A");
  await expect(icons(page)).toBeVisible();
  const [text, icon] = await Promise.all([line.boundingBox(), page.locator(".hud-objects").first().boundingBox()]);
  expect(icon.y).toBeGreaterThanOrEqual(text.y + text.height - 1);
});
