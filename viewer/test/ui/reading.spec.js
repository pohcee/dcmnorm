// Reading protocols (src/reading, docs/viewer.md "Reading protocols"): a reader goes through the steps with a key, leaves them and comes
// back, records steps of their own, changes them, and gives them away as a file.
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

const ask = (page, fn, arg) => page.evaluate(`(${fn})(DcmnormViewer.session, ${JSON.stringify(arg)})`);
const panes = (page) => page.locator("#viewport-grid .viewport-pane");
const bar = (page) => page.locator("#reading-status");
const at = (page, n) => expect(panes(page).first().locator(".hud-subtitle")).toContainText(`Slice ${n}/12`);

async function open(page, testInfo) {
  const { timeScan } = await import(path.join(__dirname, "../time-fixtures.mjs"));
  const paths = timeScan({ points: 3, slices: 12 }).map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, paths);
  await expect(panes(page).first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}
const openMenu = (page) => page.locator("#btn-protocol-select > button").click();
async function choose(page, text) {
  await openMenu(page);
  await page.locator("#protocol-select-menu a", { hasText: text }).click();
}

const lung = { center: -600, width: 1500, unit: "HU" };
const PROTOCOL = {
  type: "dcmnorm-reading-protocol", version: 1, id: "two-steps", name: "Two steps", match: { modalities: ["CT"] }, review: { status: "draft" },
  marks: { middle: { else: "middle" } },
  steps: [
    { id: "first", title: "Look at it all", hang: { layout: "1x1", panes: [{ study: "current", modality: "CT", look: { window: lung } }] }, guide: { say: "Is it whole?", why: "A part may be missing.", sources: [{ title: "A book" }] } },
    { id: "with-prior", title: "Compare", needs: ["prior"], hang: { layout: "1x2", panes: [{ study: "current" }, { study: "prior", sameAsPane: 0 }] } },
    { id: "moving", title: "Watch it", needs: ["time"], hang: { layout: "1x2", panes: [{ study: "current", modality: "CT" }, { study: "current", sameSeriesAs: 0 }] }, panes: [{ at: { mark: "middle" } }, null], play: [{ pane: 1 }], ask: { measure: "length", pane: 0 }, report: { findings: "Size: [size]." } },
  ],
};

test("a reader goes through the steps with N, back as they left them, and ends them", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await expect(page.locator("#sidebar-tab-reading")).toBeHidden();
  expect(await ask(page, (s, p) => s.reading.start(p, { mode: "learning" }), PROTOCOL)).toBe(true);
  await expect(page.locator("#sidebar-tab-reading")).toHaveAttribute("aria-selected", "true");
  await expect(bar(page)).toContainText("1 of 2");
  const guide = page.locator("#sidebar-pane-reading");
  await expect(guide).toContainText("Is it whole?");
  await expect(guide).toContainText("there is no prior study");
  await expect(panes(page)).toHaveCount(1);
  await expect(panes(page).first()).toContainText("WL -600 / WW 1500");
  await page.keyboard.press("End");
  await at(page, 12);
  await page.keyboard.press("n");
  await expect(bar(page)).toContainText("2 of 2");
  await expect(panes(page)).toHaveCount(2);
  await expect.poll(() => ask(page, (s) => [s.playback.state(0).playing, s.playback.state(1).playing])).toEqual([false, true]);
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.viewerToolMode)).toBe("measure-length");
  await expect.poll(() => ask(page, (s) => s.reading.state().status)).toBe("reading");
  await page.keyboard.press("Shift+N");
  await expect(bar(page)).toContainText("1 of 2");
  await at(page, 12);
  expect(await ask(page, (s) => s.playback.state(0).playing)).toBe(false);
  await ask(page, (s) => s.reading.goTo("moving"));
  await guide.getByRole("button", { name: "Add to the report" }).click();
  await expect(page.locator("#dv-report-findings")).toHaveValue("Size: [size].");
  await page.keyboard.press("Escape");
  await bar(page).getByRole("button", { name: "Done" }).click();
  await expect(bar(page)).toBeHidden();
  await expect(page.locator("#sidebar-tab-reading")).toBeHidden();
  expect(await ask(page, (s) => [s.reading.state(), s.playback.state(1).playing])).toEqual([null, false]);
});

test("a reader who lays the panes out otherwise can go back to the step", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await ask(page, (s, p) => s.reading.start(p), PROTOCOL);
  await expect.poll(() => ask(page, (s) => s.reading.state().status)).toBe("reading");
  await ask(page, (s) => s.commands.run("last-image"));
  expect(await ask(page, (s) => s.reading.state().status)).toBe("reading");
  await page.evaluate(() => DV.viewportGrid.setLayout("2x2"));
  await expect.poll(() => ask(page, (s) => s.reading.state().status)).toBe("paused");
  await bar(page).getByRole("button", { name: "Return to step 1" }).click();
  await expect(panes(page)).toHaveCount(1);
  await expect.poll(() => ask(page, (s) => s.reading.state().status)).toBe("reading");
});

test("what a reader does is recorded, changed in the editor, kept, and read again", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await choose(page, "Reading protocols...");
  await page.locator("#reading-manage-modal").getByRole("button", { name: "Record a new one" }).click();
  await expect(bar(page)).toContainText("Step 1");
  await bar(page).getByRole("button", { name: "New step" }).click();
  await expect(bar(page)).toContainText("Step 2");
  await page.evaluate(() => DV.viewportGrid.setLayout("1x2"));
  await expect(panes(page)).toHaveCount(2);
  await panes(page).first().click();
  await page.keyboard.press("End");
  await ask(page, (s) => s.playback.start({ pane: 0, fps: 5 }));
  await page.waitForTimeout(500);
  await bar(page).getByRole("button", { name: "New step" }).click();
  await bar(page).getByRole("button", { name: "Finish" }).click();
  const editor = page.locator("#reading-edit-modal");
  await expect(editor).toBeVisible();
  await expect(editor.locator(".reading-panes")).toHaveText(["Pane 1, CT", /Pane 1, CT/]);
  await editor.getByLabel("Name", { exact: true }).fill("Mine");
  await editor.getByLabel("Name of the step").nth(1).fill("The last slices");
  await editor.getByLabel("What to look at").nth(1).fill("Seen on 20240506");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor.getByRole("alert")).toContainText("A date or an identifier");
  await editor.getByLabel("What to look at").nth(1).fill("Does it move?");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toBeHidden();
  const [mine] = await ask(page, (s) => s.reading.list());
  expect(mine).toMatchObject({ name: "Mine", scope: "personal", fits: true, status: "draft", steps: 2 });
  const kept = await ask(page, (s, id) => s.reading.export(id), mine.id);
  expect(kept.steps[1]).toMatchObject({ title: "The last slices", needs: ["time"], play: [{ pane: 0, fps: 5 }], guide: { say: "Does it move?" } });
  expect(JSON.stringify(kept)).not.toMatch(/SYNTHETIC|SYN-TIME|PERFUSION|2026/);
  await choose(page, "Mine");
  await expect(bar(page)).toContainText("1 of 2");
  await expect(panes(page)).toHaveCount(1);
  await expect.poll(() => ask(page, (s) => s.reading.state().status)).toBe("reading");
  await page.keyboard.press("n");
  await expect(panes(page)).toHaveCount(2);
  await at(page, 12);
  await expect.poll(() => ask(page, (s) => s.playback.state(0).playing)).toBe(true);
});

test("protocols go out as files and come in again, with the reader's settings too", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await choose(page, "Reading protocols...");
  const manager = page.locator("#reading-manage-modal");
  await expect(manager.locator(".reading-row")).toHaveCount(2);
  const file = testInfo.outputPath("two.json");
  fs.writeFileSync(file, JSON.stringify(PROTOCOL));
  await manager.locator("input[type=file]").setInputFiles(file);
  const row = manager.locator(".reading-row", { hasText: "Two steps" });
  await expect(row).toBeVisible();
  const skill = page.waitForEvent("download");
  await row.getByRole("button", { name: "Export for an agent" }).click();
  const text = fs.readFileSync(await (await skill).path(), "utf8");
  expect(text).toContain("name: two-steps");
  expect(text).toContain("### 3. Watch it");
  fs.writeFileSync(file, "{\"a\":1}");
  await manager.locator("input[type=file]").setInputFiles(file);
  await expect(manager.getByRole("alert")).toBeVisible();
  const settings = await ask(page, (s) => s.settings.export());
  expect(settings.readings).toHaveLength(1);
  await row.getByRole("button", { name: "Delete" }).click();
  await row.getByRole("button", { name: "Delete it?" }).click();
  await expect(manager.locator(".reading-row")).toHaveCount(2);
  await ask(page, (s, file) => s.settings.import(file), settings);
  await expect(manager.locator(".reading-row")).toHaveCount(3);
});

test("a host switches reading protocols off", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await ask(page, (s, p) => s.reading.start(p), PROTOCOL);
  await expect(bar(page)).toBeVisible();
  await ask(page, (s) => s.configure({ allow: { reading: false } }));
  await expect(bar(page)).toBeHidden();
  expect(await ask(page, (s, p) => s.reading.start(p), PROTOCOL)).toBe(false);
  expect(await ask(page, (s) => s.reading.list())).toEqual([]);
  await openMenu(page);
  await expect(page.locator("#protocol-select-menu")).not.toContainText("Read step by step");
});

test("a protocol plays by itself until the reader does something, and goes on with the button", async ({ page }, testInfo) => {
  await open(page, testInfo);
  const scroll = { pane: 0, mark: "middle", mm: [-10, 10] };
  const steps = [{ ...PROTOCOL.steps[0], scroll }, { ...PROTOCOL.steps[0], id: "second", title: "Again" }];
  expect(await ask(page, (s, p) => s.reading.start(p, { mode: "learning", autoplay: true }), { ...PROTOCOL, steps })).toBe(true);
  const slice = () => panes(page).first().locator(".hud-subtitle").textContent();
  const first = await slice();
  await expect.poll(slice).not.toBe(first); // it scrolls
  const state = () => ask(page, (s) => s.reading.state().autoplay);
  expect(await state()).toBe("playing");
  await panes(page).first().locator(".viewport-area").click({ position: { x: 200, y: 200 } });
  expect(await state()).toBe("paused");
  await expect(bar(page)).toContainText("1 of 2");
  await bar(page).getByRole("button", { name: "Play the steps" }).click();
  await expect(bar(page)).toContainText("2 of 2", { timeout: 25000 });
  await bar(page).getByRole("button", { name: "Pause" }).click();
  expect(await state()).toBe("paused");
});

test("a protocol that was imported is watched from the list", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await ask(page, (s, p) => s.reading.import(p), PROTOCOL);
  await choose(page, "Reading protocols...");
  await page.locator(".reading-row", { hasText: "Two steps" }).getByRole("button", { name: "Watch" }).click();
  await expect(bar(page)).toContainText("1 of 2");
  await expect(bar(page).getByRole("button", { name: "Pause" })).toBeVisible();
});

test("Shift+N goes back also where the host gave N itself to the next step", async ({ page }, testInfo) => {
  await open(page, testInfo);
  await ask(page, (s) => s.configure({ shortcuts: { "reading-next-step": "N" } }));
  await ask(page, (s, p) => s.reading.start(p), PROTOCOL);
  await page.keyboard.press("n");
  await expect(bar(page)).toContainText("2 of 2");
  await page.keyboard.press("Shift+N");
  await expect(bar(page)).toContainText("1 of 2");
});
