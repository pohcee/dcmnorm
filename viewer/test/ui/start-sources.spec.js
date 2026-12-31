const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// What a page offers on the start screen (mount's startScreen.sources, src/viewer/start-sources.js, docs/viewer.md): which, in which order, and sources of
// its own.

// Mounts the viewer with `sources`: "folder", "files", "drop", or "worklist", a source of the page with a button for each thing it can do.
const mounted = (page, sources, more = {}) => page.evaluate(async ({ sources: names, more: options }) => {
  const host = window.__host;
  const { mount } = await import(host.module);
  if (host.session) await host.session.close();
  host.told = [];
  const studyUid = "1.2.826.0.1.3680043.10.1512.90.1";
  const refusing = { contract: "1.5", related: async () => [], open: async () => { throw Object.assign(new Error("the archive is closed"), { code: "DV_STORAGE_FAILED" }); } };
  const worklist = {
    id: "worklist", label: "Open from the worklist...", icon: "list", title: "Worklist", about: "Who is next",
    render(panel, ctx) {
      host.ctx = ctx;
      const credit = Object.assign(document.createElement("span"), { textContent: "From the worklist" });
      const does = {
        Provider: async () => ctx.open({ provider: await host.provider("A"), credit }),
        Refusing: () => ctx.open({ storage: refusing, studyUid }),
        "Other contract": () => ctx.open({ storage: { ...refusing, contract: "9.0" }, studyUid }),
        Nothing: () => ctx.open({}),
        Leave: () => ctx.close(),
      };
      for (const [name, act] of Object.entries(does)) {
        const button = Object.assign(document.createElement("button"), { type: "button", textContent: name });
        button.onclick = () => Promise.resolve(act()).then((session) => host.told.push(session ? `opened ${session === host.session}` : "done"), (error) => host.told.push(error.message));
        panel.append(button);
      }
      return () => host.told.push(`gone ${ctx.signal.aborted}`);
    },
  };
  const broken = { id: "broken", label: "Broken", render() { throw new Error("no worklist today"); } };
  host.session = await mount(document.getElementById("viewer"), { ...options, startScreen: { sources: names.map((name) => ({ worklist, broken })[name] || name) } });
  host.session.opened.catch(() => {});
}, { sources, more });
const told = (page) => page.evaluate(() => window.__host.told);
const buttons = (page) => page.locator("#viewer .local-start-actions .btn:visible");
const drop = (page) => page.locator("#viewer #local-drop");

test("the page says what is offered, and in which order", async ({ page }) => {
  await hostPage(page);
  await mounted(page, ["worklist", "files"]);
  await expect(buttons(page)).toHaveText([/Open from the worklist/, /Open files/]);
  await expect(buttons(page).first()).toHaveClass(/btn-primary/);
  await expect(buttons(page).nth(1)).not.toHaveClass(/btn-primary/);
  await expect(drop(page)).toBeHidden();
  await expect(page.locator("#viewer #ws-status")).toBeHidden(); // "Local files"
  await mounted(page, ["drop"], { branding: { start: { title: "Drop a study", drop: "Here" } } });
  await expect(buttons(page)).toHaveCount(0);
  await expect(drop(page)).toHaveText("Here");
  await mounted(page, ["files", "folder", "drop"]);
  await expect(buttons(page)).toHaveText([/Open files/, /Open folder/]);
});

test("several sources of the page are in a menu beside the viewer's own, and are buttons without those", async ({ page }) => {
  await hostPage(page);
  const menu = page.locator("#viewer #local-start-others ul");
  await mounted(page, ["files", "worklist", "drop", "broken"], { branding: { start: { others: "From the clinic" } } });
  await expect(buttons(page)).toHaveText([/Open files/, "From the clinic"]);
  await expect(menu).toBeHidden();
  const toggle = buttons(page).nth(1);
  await toggle.press("Enter");
  await expect(menu.getByRole("menuitem")).toHaveText([/Open from the worklist.*Who is next/, "Broken"]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await toggle.click();
  await menu.getByRole("menuitem").first().click();
  await expect(page.getByRole("region", { name: "Worklist" })).toBeVisible();
  await page.getByRole("button", { name: "Back" }).click();
  await expect(toggle).toBeFocused();
  await expect(menu).toBeHidden();
  await mounted(page, ["worklist", "files", "broken"]);
  await expect(buttons(page)).toHaveText(["Open from the web", /Open files/]);
  await expect(buttons(page).first()).toHaveClass(/btn-primary/);
  await mounted(page, ["worklist", "broken", "drop"]);
  await expect(buttons(page)).toHaveText([/Open from the worklist/, "Broken"]);
});

test("a list that can't be used is refused before anything is drawn", async ({ page }) => {
  await hostPage(page);
  const said = (startScreen) => page.evaluate(async (given) => {
    const { mount } = await import(window.__host.module);
    return mount(document.getElementById("viewer"), { startScreen: given }).then(() => "mounted", (error) => `${error.name}: ${error.message}`);
  }, startScreen);
  expect(await said({ sources: ["cloud"] })).toBe('TypeError: startScreen.sources: there is no source "cloud"');
  expect(await said({ sources: [] })).toMatch(/^TypeError/);
  expect(await said(null)).toMatch(/^TypeError/);
  expect(await page.locator("#viewer > *").count()).toBe(0);
});

test("a source's panel opens a study: its credit is in the status bar, and nothing is said of this computer", async ({ page }) => {
  await hostPage(page);
  await mounted(page, ["folder", "worklist", "drop"]);
  await buttons(page).nth(1).click();
  await expect(page.getByRole("region", { name: "Worklist" })).toBeVisible();
  await expect(buttons(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Provider" }).click();
  await expectImage(page);
  await expect(page.locator("#viewer #dv-study-credit")).toHaveText("From the worklist");
  await expect.poll(() => told(page)).toEqual(["gone true", "opened true"]);
  await expect(page.locator("#viewer .dv-brand-subtitle")).toBeHidden();
  await expect(page.locator("#viewer #ws-status")).toBeHidden();
  await expect(page.locator("#viewer .dv-brand-version")).toBeVisible();
  expect(await page.evaluate(() => window.DV.DcmnormViewer.sink()?.kind)).toBeTruthy();
});

test("back, by the reader or the source, ends the panel and gives its button the focus", async ({ page }) => {
  await hostPage(page);
  await mounted(page, ["files", "worklist"]);
  const own = buttons(page).nth(1);
  for (const name of ["Back", "Leave"]) {
    await own.click();
    await page.getByRole("button", { name }).click();
    await expect(own).toBeFocused();
    await expect(page.locator("#viewer #local-source-body > *")).toHaveCount(0);
  }
  expect((await told(page)).filter((one) => one === "gone true")).toHaveLength(2);
  // What is left of it opens nothing any more.
  expect(await page.evaluate(() => window.__host.ctx.open({ provider: {} }).catch((error) => error.name))).toBe("AbortError");
});

test("what can't be opened is said over the panel, which is there again", async ({ page }) => {
  await hostPage(page);
  await mounted(page, ["worklist"]);
  await buttons(page).first().click();
  const message = page.locator("#viewer #local-start-message");
  await page.getByRole("button", { name: "Refusing" }).click();
  await expect(message).toContainText("the archive is closed");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(message).toContainText("the archive is closed");
  await page.getByRole("button", { name: "Other contract" }).click();
  await expect(message).toContainText("contract 9.0");
  await page.getByRole("button", { name: "Nothing" }).click();
  await expect.poll(() => told(page)).toEqual(["the archive is closed", expect.stringContaining("contract 9.0"), expect.stringContaining("a storage with its studyUid, or a provider")]);
  await page.getByRole("button", { name: "Provider" }).click();
  await expectImage(page);
});

test("a source that can't be shown leaves the start screen as it was", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/a source of the start screen could not be shown/);
  await hostPage(page);
  await mounted(page, ["files", "broken"]);
  await buttons(page).nth(1).click();
  await expect(page.locator("#viewer #local-start-message")).toHaveText("no worklist today");
  await expect(buttons(page)).toHaveCount(2);
});

test("on a small screen the start screen begins at its top, and scrolls to its end", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 400 });
  await hostPage(page);
  await mounted(page, ["folder", "files", "worklist", "broken", "drop"]);
  const start = page.locator("#viewer #local-start");
  const top = async (one) => (await one.boundingBox()).y;
  expect(await start.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  expect(await top(start.locator("h1"))).toBeGreaterThanOrEqual(await top(start));
  await buttons(page).last().click({ trial: true });
});
