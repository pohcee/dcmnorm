// What the page asks of a pane: session.playback, session.commands and view.open's `pane` (src/extensions/pane-control.js, docs/viewer.md
// "Control from the page").
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

const ask = (page, fn, arg) => page.evaluate(`(${fn})(DcmnormViewer.session, ${JSON.stringify(arg)})`);
const panes = (page) => page.locator("#viewport-grid .viewport-pane");

async function open(page, testInfo) {
  const { timeScan } = await import(path.join(__dirname, "../time-fixtures.mjs"));
  const paths = timeScan().map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, paths);
  await expect(panes(page).first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  const series = await ask(page, (s) => s.layout.get().screens[0].panes[0].series);
  await ask(page, (s, uid) => s.layout.set({ screens: [{ screenId: "main", rows: 1, cols: 2, panes: [{ series: uid }, { series: uid }] }], active: { screenId: "main", pane: 0 } }), series);
  await expect(panes(page).nth(1)).toHaveAttribute("data-picture", /./);
}

test("the page plays and stops the cine of any pane", async ({ page }, testInfo) => {
  await open(page, testInfo);
  expect(await ask(page, (s) => s.playback.state(1))).toMatchObject({ playing: false, canPlay: true, of: "time", index: 0, count: 5 });
  expect(await ask(page, (s) => s.playback.start({ pane: 1, fps: 20 }))).toBe(true);
  expect(await ask(page, (s) => [s.playback.state(1), s.playback.state(0).playing, s.view.state().pane])).toMatchObject([{ playing: true, fps: 20 }, false, 0]);
  await expect.poll(() => ask(page, (s) => s.playback.state(1).index)).toBeGreaterThan(1);
  await expect(panes(page).nth(1).locator(".time-play")).toHaveAttribute("aria-pressed", "true");
  await ask(page, (s) => s.playback.stop({ pane: 0 }));
  expect(await ask(page, (s) => s.playback.state(1).playing)).toBe(true);
  await ask(page, (s) => s.playback.stop());
  expect(await ask(page, (s) => s.playback.state(1).playing)).toBe(false);
  expect(await ask(page, (s) => [s.playback.state(7), s.playback.start({ pane: 7 })])).toEqual([null, false]);
  for (const wrong of [{ pane: -1 }, { pane: "1" }, { fps: 0 }, { fps: 121 }]) expect(await ask(page, (s, given) => { try { s.playback.start(given); return ""; } catch (e) { return e.name; } }, wrong)).toBe("TypeError");
});

test("a command by its name does what its key does, in the pane that is named", async ({ page }, testInfo) => {
  await open(page, testInfo);
  expect(await ask(page, (s) => s.commands.run("last-image", { pane: 1 }))).toBe(true);
  await expect(panes(page).nth(1).locator(".hud-subtitle")).toContainText("Slice 6/6");
  await expect(panes(page).first().locator(".hud-subtitle")).toContainText("Slice 1/6");
  expect(await ask(page, (s) => s.view.state().pane)).toBe(1);
  expect(await ask(page, (s) => s.commands.run("measure-length"))).toBe(true);
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[1].viewerToolMode)).toContain("length");
  expect(await ask(page, (s) => [s.commands.run("fusion-more"), s.commands.run("next-image", { pane: 9 })])).toEqual([false, false]);
  await ask(page, (s) => s.configure({ tools: { hide: ["window"] } }));
  expect(await ask(page, (s) => s.commands.run("window-auto"))).toBe(false);
  expect(await ask(page, (s) => { try { s.commands.run("no-such"); return ""; } catch (e) { return e.name; } })).toBe("TypeError");
});

test("view.open shows it in the pane that is named", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await ask(page, (s) => s.commands.run("last-image", { pane: 0 }));
  const { view } = await ask(page, (s) => s.view.state(0));
  expect(await ask(page, (s, kept) => s.view.open({ view: kept }, { pane: 1 }), view)).toBe(true);
  await expect(panes(page).nth(1).locator(".hud-subtitle")).toContainText("Slice 6/6");
  expect(await ask(page, (s) => s.view.state().pane)).toBe(1);
  expect(await ask(page, (s, kept) => s.view.open({ view: kept }, { pane: 5 }), view)).toBe(false);
});
