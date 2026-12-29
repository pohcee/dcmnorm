const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// "Text on the images" (src/config/overlay-editor.js): the reader makes rules of what the corners of the panes say, which
// are saved for the reader: in the browser, or in the host's stores.overlays.

const FIRST = "1.2.826.0.1.3680043.10.1512.1";
const pane = (page, n = 0) => page.locator("#viewer .viewport-pane").nth(n);
const hud = (page, name, n = 0) => pane(page, n).locator(`.viewport-hud-${name}`);
const editor = (page) => page.locator("#overlay-editor");
const corner = (page, id) => editor(page).locator(`.oe-corner[data-corner="${id}"]`);
const chips = (page, id) => corner(page, id).locator(".oe-chip");
const choice = (page, name) => editor(page).locator(".oe-choice").filter({ has: page.getByText(name, { exact: true }) }).first();
const save = (page) => editor(page).locator(".oe-save");
const own = (page) => page.evaluate(() => window.__host.session.overlayRules.get().filter(({ scope }) => scope === "personal"));

// The CT of 12 slices in the active pane. `store`: the host keeps the rules, in window.__kept.
async function open(page, { config = {}, store = false, kept = null } = {}) {
  await hostPage(page);
  await page.evaluate(
    ({ studyUid, config, store, kept }) => {
      window.__kept = { personal: kept, org: null };
      window.__saves = [];
      const overlays = {
        load: async () => Object.fromEntries(Object.entries(window.__kept).map(([scope, set]) => [scope, { set: structuredClone(set), version: window.__saves.length }])),
        save: async (scope, set) => {
          window.__saves.push({ scope, set: structuredClone(set) });
          if (window.__fail) throw window.__fail;
          window.__kept[scope] = structuredClone(set);
          return window.__saves.length;
        },
      };
      return window.__host.open({ studyUid, config, ...(store ? { stores: { overlays } } : {}) });
    },
    { studyUid: FIRST, config, store, kept },
  );
  await expect(pane(page)).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  await page.evaluate((study) => {
    const { seriesList } = globalThis.DV.studyStore.getEntry(study);
    return globalThis.DV.viewportGrid.activateSeriesInPane(0, study, seriesList.findIndex((s) => s.seriesInstanceUID.endsWith(".6")));
  }, FIRST);
  await expect(pane(page).locator(".hud-subtitle")).toContainText("/12");
}
async function edit(page) {
  await page.evaluate(() => window.__host.session.overlayRules.edit());
  await expect(editor(page)).toBeVisible();
}
async function addRule(page) {
  await editor(page).locator(".oe-rules select").first().selectOption({ label: "New, for this image" });
  await expect(editor(page).locator(".oe-one[aria-pressed='true']")).toContainText("CT images");
}

test("a rule made in the editor is what the panes say, and is there again after a reload", async ({ page }) => {
  await open(page);
  await page.locator("#viewer #btn-overlay-rules").evaluate((el) => el.click());
  await expect(editor(page)).toBeVisible();
  // The viewer's own rules can be read, not changed.
  await expect(save(page)).toBeDisabled();
  await expect(corner(page, "tl").locator(".oe-from")).toHaveText("From: Everything else");
  const [left, right] = await Promise.all(["tl", "tr"].map((id) => corner(page, id).boundingBox()));
  expect(left.x).toBeLessThan(right.x);
  expect(Math.abs(left.y - right.y)).toBeLessThan(2);
  for (const name of ["Slides", "Everything else"]) {
    await editor(page).locator(".oe-one").filter({ hasText: name }).click();
    await expect(editor(page).locator(".oe-rule").getByLabel("Name")).toHaveValue(name);
    await expect(editor(page).getByRole("button", { name: "Copy to my rules" })).toBeVisible();
  }
  await addRule(page);
  await corner(page, "tr").locator(".oe-corner-name").click();
  await choice(page, "Patient ID").click();
  await expect(chips(page, "tr")).toHaveText(["SYN-A"]);
  await editor(page).locator(".oe-fixed input").fill("<i>note</i>");
  await editor(page).locator(".oe-fixed input").press("Enter");
  await expect(chips(page, "tr")).toHaveText(["SYN-A", "<i>note</i>"]);
  // Nothing on the pane before it is saved.
  await expect(hud(page, "top-right")).not.toContainText("SYN-A");
  await save(page).click();
  await expect(editor(page)).toHaveCount(0);
  await expect(hud(page, "top-right")).toContainText("SYN-A");
  await expect(hud(page, "top-right")).toContainText("<i>note</i>");
  await expect(hud(page, "top-left").locator(".hud-title")).toBeVisible();
  expect(await own(page)).toHaveLength(1);

  await page.evaluate(() => window.__host.session.close());
  await open(page);
  await expect(hud(page, "top-right")).toContainText("SYN-A");
  // And it is deleted again.
  await edit(page);
  await editor(page).getByRole("button", { name: "Delete this rule" }).click();
  await save(page).click();
  await expect(hud(page, "top-right")).not.toContainText("SYN-A");
});

test("values are dragged, moved with buttons, given words around them, and taken out", async ({ page }) => {
  await open(page);
  await edit(page);
  await addRule(page);
  // To a corner that the rule didn't set: it keeps what it said.
  await choice(page, "Accession number").dragTo(corner(page, "br").locator(".oe-corner-head"));
  await expect(corner(page, "br").locator("input[type=checkbox]")).toBeChecked();
  await expect(chips(page, "br").filter({ hasText: "ACC-LOCAL" })).toHaveCount(1);
  expect(await chips(page, "br").count()).toBeGreaterThan(1);
  // From one corner to the other.
  await chips(page, "br").filter({ hasText: "ACC-LOCAL" }).dragTo(corner(page, "tr").locator(".oe-corner-head"));
  await expect(chips(page, "tr")).toHaveText(["ACC-LOCAL"]);
  await expect(chips(page, "br").filter({ hasText: "ACC-LOCAL" })).toHaveCount(0);
  await chips(page, "tr").click();
  await editor(page).locator(".oe-value").getByLabel("Before").fill("Acc ");
  await expect(chips(page, "tr")).toHaveText(["Acc ACC-LOCAL"]);
  await editor(page).getByRole("button", { name: "Move left" }).click();
  await expect(chips(page, "tl").filter({ hasText: "Acc ACC-LOCAL" })).toHaveCount(1);
  await chips(page, "tl").filter({ hasText: "Acc ACC-LOCAL" }).press("Delete");
  await expect(chips(page, "tl").filter({ hasText: "ACC-LOCAL" })).toHaveCount(0);
  // An attribute that is on no list, by its keyword.
  await editor(page).locator(".oe-palette input[type=search]").fill("InstanceNumber");
  await expect(editor(page).locator(".oe-choice").first()).toBeVisible();
  // A long line is said to be cut.
  await corner(page, "tr").locator(".oe-corner-name").click();
  await editor(page).locator(".oe-fixed input").fill("a long line ".repeat(9).trim());
  await editor(page).getByRole("button", { name: "Add", exact: true }).click();
  await expect(editor(page).locator(".oe-warn.text-warning")).toContainText("Top right");
});

test("leaving with changes asks first", async ({ page }) => {
  await open(page);
  await edit(page);
  await page.keyboard.press("Escape");
  await expect(editor(page)).toHaveCount(0);
  await edit(page);
  await addRule(page);
  await page.keyboard.press("Escape");
  await expect(editor(page)).toContainText("Your changes are not saved.");
  await editor(page).getByRole("button", { name: "Go on" }).click();
  await editor(page).locator(".oe-cancel").click();
  await editor(page).locator(".oe-discard").click();
  await expect(editor(page)).toHaveCount(0);
  expect(await own(page)).toEqual([]);
});

test("the host's store: saved there, a failure keeps the changes, a conflict is the reader's to settle", async ({ page }) => {
  const rule = (name) => ({ id: "mine", name, match: { modalities: ["CT"] }, corners: { tr: [[{ text: name }]] } });
  await open(page, { store: true, kept: { version: 1, rules: [rule("ONE")] } });
  await expect(hud(page, "top-right")).toContainText("ONE");
  await edit(page);
  const name = editor(page).locator(".oe-main").getByLabel("Name");
  await name.fill("Mine");
  await page.evaluate(() => (window.__fail = new Error("offline")));
  await save(page).click();
  await expect(editor(page)).toContainText("Your changes are still here");
  await expect(name).toHaveValue("Mine");
  // Changed at another workstation meanwhile.
  await page.evaluate((theirs) => {
    window.__fail = Object.assign(new Error("changed"), { status: 409 });
    window.__kept.personal = { version: 1, rules: [theirs] };
  }, rule("THEIRS"));
  await save(page).click();
  await expect(editor(page)).toContainText("Changed elsewhere meanwhile");
  await page.evaluate(() => (window.__fail = null));
  await editor(page).getByRole("button", { name: "Use theirs" }).click();
  await expect(hud(page, "top-right")).toContainText("THEIRS");
  await editor(page).locator(".oe-one").filter({ hasText: "THEIRS" }).click();
  await name.fill("Again");
  await save(page).click();
  await expect(editor(page)).toHaveCount(0);
  expect(await page.evaluate(() => window.__kept.personal.rules.map((one) => one.name))).toEqual(["Again"]);
  // There is no button for the organization unless the host lets this reader.
  expect(await page.evaluate(() => window.__saves.every(({ scope }) => scope === "personal"))).toBe(true);
});

test("the organization's rules: read only, unless the host allows it", async ({ page }) => {
  const overlay = { version: 1, rules: [{ id: "site", name: "Site", match: {}, corners: { tr: [[{ text: "SITE" }]] } }] };
  await open(page, { config: { overlay } });
  await expect(hud(page, "top-right")).toContainText("SITE");
  await edit(page);
  await expect(editor(page).locator(".oe-save-org")).toHaveCount(0);
  await editor(page).locator(".oe-one").filter({ hasText: "Site" }).click();
  await expect(corner(page, "tr").locator("input[type=checkbox]")).toHaveCount(0);
  await editor(page).getByRole("button", { name: "Copy to my rules" }).click();
  await expect(chips(page, "tr")).toBeEnabled();
  await page.evaluate(() => window.__host.session.close());

  await open(page, { store: true, config: { allow: { editOrgOverlays: true } } });
  await edit(page);
  await editor(page).locator(".oe-rules select").last().selectOption({ label: "New, for this image" });
  await corner(page, "tr").locator(".oe-corner-name").click();
  await choice(page, "Patient ID").click();
  await editor(page).locator(".oe-save-org").click();
  await expect(hud(page, "top-right")).toContainText("SYN-A");
  expect(await page.evaluate(() => window.__saves.map(({ scope }) => scope))).toEqual(["org"]);
});

test("rules as a file: out of one browser, into another", async ({ page }) => {
  await open(page);
  await edit(page);
  await addRule(page);
  await corner(page, "tr").locator(".oe-corner-name").click();
  await choice(page, "Patient ID").click();
  const [download] = await Promise.all([page.waitForEvent("download"), editor(page).locator(".oe-export").click()]);
  expect(download.suggestedFilename()).toBe("overlay-rules.json");
  const file = await download.path();
  await editor(page).locator(".oe-cancel").click();
  await editor(page).locator(".oe-discard").click();
  await edit(page);
  const input = editor(page).locator("input[type=file]");
  await input.setInputFiles({ name: "x.json", mimeType: "application/json", buffer: Buffer.from("[1]") });
  await expect(editor(page)).toContainText("This file has no rules");
  await input.setInputFiles(file);
  await expect(editor(page)).toContainText("1 rule was imported");
  await save(page).click();
  await expect(hud(page, "top-right")).toContainText("SYN-A");
});

test("switched off by the host: no editor, and the reader's own rules are not used", async ({ page }) => {
  await open(page);
  await edit(page);
  await addRule(page);
  await corner(page, "tr").locator(".oe-corner-name").click();
  await choice(page, "Patient ID").click();
  await save(page).click();
  await expect(hud(page, "top-right")).toContainText("SYN-A");
  await edit(page);
  await page.evaluate(() => window.__host.session.configure({ allow: { editOverlays: false } }));
  await expect(editor(page)).toHaveCount(0);
  await expect(hud(page, "top-right")).not.toContainText("SYN-A");
  await expect(page.locator("#viewer #btn-overlay-rules")).toBeHidden();
});

test("the study's role: the host says which study is the baseline", async ({ page }) => {
  const text = (value) => ({ tr: [[{ text: value }]] });
  const overlay = {
    version: 1,
    rules: [
      { id: "b", match: { study: ["baseline"] }, corners: text("BASE") },
      { id: "c", match: { study: ["current"] }, corners: text("NOW") },
    ],
  };
  await open(page, { config: { overlay } });
  await expect(hud(page, "top-right")).toContainText("NOW");
  await page.evaluate((uid) => window.__host.session.setStudyRoles({ [uid]: "baseline" }), FIRST);
  await expect(hud(page, "top-right")).toContainText("BASE");
});

test("a low pane: the last lines of plain text go, and come back with the room", async ({ page }) => {
  const overlay = { version: 1, rules: [{ id: "many", match: {}, corners: { tl: [...Array.from({ length: 7 }, (_, i) => [{ text: `L${i}` }]), [{ value: "study" }]] } }] };
  await open(page, { config: { overlay } });
  const seen = () => hud(page, "top-left").locator(".hud-line").evaluateAll((lines) => lines.filter((line) => line.getClientRects().length).map((line) => line.textContent.trim()));
  await expect.poll(seen).toHaveLength(8);
  await page.evaluate(() => globalThis.DV.viewportGrid.setLayout("3x3", { autoFill: false }));
  await page.setViewportSize({ width: 1000, height: 600 });
  await expect.poll(async () => (await seen()).length).toBeLessThan(6);
  expect((await seen())[0]).toBe("L0");
  expect((await seen()).at(-1)).toBe("2026-11-01");
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => globalThis.DV.viewportGrid.setLayout("1x1"));
  await expect.poll(seen).toHaveLength(8);
});
