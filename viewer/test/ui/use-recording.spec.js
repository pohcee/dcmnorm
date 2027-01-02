// How a reader uses the viewer, recorded for those who design it (src/use-recording, docs/viewer.md "How a reader uses the viewer"): only where
// the host allows it, always with a sign, and with nothing of the patient in it.
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

const ask = (page, fn, arg) => page.evaluate(`(${fn})(DcmnormViewer.session, ${JSON.stringify(arg)})`);
const panes = (page) => page.locator("#viewport-grid .viewport-pane");
const sign = (page) => page.locator("#use-recording-status");

async function open(page, testInfo) {
  const { timeScan } = await import(path.join(__dirname, "../time-fixtures.mjs"));
  const paths = timeScan({ points: 2 }).map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, paths);
  await expect(panes(page).first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

test("nothing is recorded unless the host allows it", async ({ page }, testInfo) => {
  await open(page, testInfo);
  expect(await ask(page, (s) => [s.useRecording.start(), s.useRecording.state().recording])).toEqual([false, false]);
  await expect(sign(page)).toBeHidden();
  await page.locator("#btn-protocol-select > button").click();
  await expect(page.locator("#protocol-select-menu")).not.toContainText("Record how I use the viewer");
});

test("what the reader does is recorded by the name of the control, never by what is written on it", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await ask(page, (s) => { window.heard = []; s.on("use-recording-changed", (e) => window.heard.push(e)); s.configure({ allow: { recordUse: true } }); });
  expect(await ask(page, (s) => s.useRecording.start())).toBe(true);
  await expect(sign(page)).toContainText("Your use is recorded");
  await panes(page).first().hover();
  for (let i = 0; i < 3; i += 1) await page.mouse.wheel(0, 100);
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("F9"); // no command
  await page.locator("#sidebar-tab-report").click();
  await page.locator("#dv-report-findings").fill("Mass of Jane Doe");
  await page.locator("#sidebar-tab-series").click();
  await page.locator(".thumb-item").first().click();
  await page.evaluate(() => DV.viewportGrid.setLayout("1x2"));
  await page.waitForTimeout(700);
  const file = await ask(page, (s) => s.useRecording.stop());
  await expect(sign(page)).toBeHidden();
  expect(file).toMatchObject({ type: "dcmnorm-use-recording", version: 1 });
  expect(file.summary.keys).toEqual({ "next-image": 3 });
  expect(file.summary.scroll.steps).toBe(3);
  expect(file.summary.controls).toMatchObject({ "sidebar-tab-report": 1, "sidebar-tab-series": 1 });
  expect(file.summary.layouts).toEqual({ "1x2": 1 });
  expect(file.summary.travelPx).toBeGreaterThan(0);
  expect(JSON.stringify(file)).not.toMatch(/SYNTHETIC|SYN-TIME|PERFUSION|Jane|Mass|2026|\d\.\d+\.\d+\.\d+/);
  fs.writeFileSync(testInfo.outputPath("file.json"), JSON.stringify(file));
  await expect.poll(() => page.evaluate(() => window.heard.map((e) => [e.recording, !!e.file]))).toEqual([[true, false], [false, true]]);
  const count = await ask(page, (s) => s.useRecording.state().events);
  expect(count).toBe(0);
});

test("a reader records their own use from the menu, stops it, and gets the file", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await ask(page, (s) => s.configure({ allow: { recordUse: true } }));
  await page.locator("#btn-protocol-select > button").click();
  await page.locator("#protocol-select-menu a", { hasText: "Record how I use the viewer" }).click();
  await expect(sign(page)).toBeVisible();
  const download = page.waitForEvent("download");
  await sign(page).getByRole("button", { name: "Stop" }).click();
  const file = JSON.parse(fs.readFileSync(await (await download).path(), "utf8"));
  expect(file.type).toBe("dcmnorm-use-recording");
  await ask(page, (s) => s.useRecording.start());
  await expect(sign(page)).toBeVisible();
  await ask(page, (s) => s.configure({ allow: { recordUse: false } }));
  await expect(sign(page)).toBeHidden();
});
