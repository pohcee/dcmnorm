const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// Hanging protocols that several applications share (docs/viewer.md "Stores"): a bridge keeps them, the open viewer follows what
// others change, and tells the page what is changed here. And two windows of the viewer with this browser's own store.

let files;
let PAIR;
test.beforeAll(async () => {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  PAIR = F.PAIR;
  files = { C: F.petCtWithSlides(wasm, "C").files.map((f) => ({ path: f.path, base64: Buffer.from(f.bytes).toString("base64") })) };
});
const $ = (page, selector) => page.locator(`#viewer ${selector}`);
const menuText = (page) => $(page, "#protocol-select-menu").evaluate((el) => el.textContent);
const manage = (page) => page.locator("#hp-manage-modal");

async function open(page, withBridge) {
  await hostPage(page, { files });
  await page.evaluate(async ({ uid, shared }) => {
    const { load } = await import(window.__host.module);
    await load(document.body);
    const listeners = new Set();
    const protocol = (id, name) => ({ id, name, scope: "org", version: 1, auto: false, match: {}, layout: "1x1", panes: [{ study: "current" }] });
    const bridge = (window.bridge = {
      all: [protocol("a", "Shared A")],
      protocol,
      push(all) {
        bridge.all = all;
        listeners.forEach((listener) => listener());
      },
      listeners,
    });
    const protocols = {
      list: async () => structuredClone(bridge.all),
      create: async (p) => {
        const made = { ...p, id: "mine", version: 1 };
        bridge.push([...bridge.all, made]);
        return made;
      },
      update: async (id, p) => {
        const next = { ...p, version: p.version + 1 };
        bridge.push(bridge.all.map((held) => (held.id === id ? next : held)));
        return next;
      },
      remove: async (id) => bridge.push(bridge.all.filter((held) => held.id !== id)),
      reorder: async () => {},
      onChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    window.told = [];
    const source = globalThis.DVStudySource.wasm({ provider: await window.__host.provider("C") });
    await window.__host.open({ source, studyUid: uid, ...(shared ? { stores: { protocols } } : {}) });
    window.__host.session.on("protocols-changed", ({ source: from, protocols: all, added, updated, removed }) => window.told.push([from, all.map((p) => p.name), added.length, updated, removed]));
  }, { uid: PAIR.C.petCt, shared: withBridge });
  await expect($(page, '.viewport-pane[data-picture="full"]').first()).toBeVisible({ timeout: 30000 });
}
const told = (page) => page.evaluate(() => window.told.splice(0));

test("the open viewer follows a bridge, tells it what is changed here, and leaves the screen alone", async ({ page }) => {
  await open(page, true);
  expect(await menuText(page)).toContain("Shared A");
  const before = await page.evaluate(() => window.__host.session.layout.get());
  await page.evaluate(() => window.bridge.push([{ ...window.bridge.protocol("a", "Renamed elsewhere"), version: 2 }, window.bridge.protocol("b", "Shared B")]));
  await expect.poll(() => menuText(page)).toContain("Renamed elsewhere");
  expect(await menuText(page)).toContain("Shared B");
  expect(await told(page)).toEqual([["store", ["Renamed elsewhere", "Shared B"], 1, ["a"], []]]);
  expect(await page.evaluate(() => window.__host.session.layout.get())).toEqual(before);

  await page.evaluate(() => window.__host.session.hanging.saveCurrentAs({ name: "From the viewer" }));
  await expect.poll(() => page.evaluate(() => window.told.length)).toBe(1);
  expect((await told(page))[0].slice(0, 3)).toEqual(["viewer", expect.arrayContaining(["From the viewer"]), 1]);

  // The dialog that is open follows, but not over a name being typed.
  await page.evaluate(() => window.__host.session.hanging.edit("mine"));
  await expect(manage(page).locator(".hp-manage-name")).toHaveCount(3);
  await page.evaluate(() => window.bridge.push(window.bridge.all.filter((p) => p.id !== "b")));
  await expect(manage(page).locator(".hp-manage-name")).toHaveCount(2);
  const mine = manage(page).locator('[data-protocol-id="mine"]');
  await mine.locator(".hp-manage-rename").click();
  await mine.locator(".hp-manage-name-input").fill("Typed");
  await page.evaluate(() => window.bridge.push([...window.bridge.all, window.bridge.protocol("c", "Shared C")]));
  await expect.poll(() => menuText(page)).toContain("Shared C");
  await expect(mine.locator(".hp-manage-name-input")).toHaveValue("Typed");
  await mine.locator(".hp-manage-rename-ok").click();
  await expect(manage(page).locator(".hp-manage-name")).toHaveCount(3);
  await expect(mine.locator(".hp-manage-name")).toHaveText("Typed");
  await expect.poll(() => page.evaluate(() => window.told.length)).toBe(3);
  expect((await told(page)).map(([from, , added, updated, removed]) => [from, added, updated, removed])).toEqual([
    ["store", 0, [], ["b"]], ["store", 1, [], []], ["viewer", 0, ["mine"], []],
  ]);

  // A host without a subscription.
  expect(await page.evaluate(async () => {
    window.bridge.all = [];
    return (await window.__host.session.hanging.refresh()).length;
  })).toBe(0);
  await page.evaluate(() => window.__host.session.close({ ask: false }));
  expect(await page.evaluate(() => window.bridge.listeners.size)).toBe(0);
});

test("a protocol deleted elsewhere while its dialog is still opening", async ({ page }) => {
  await open(page, true);
  await page.evaluate(() => window.__host.session.hanging.saveCurrentAs({ name: "From the viewer" }));
  const seen = await page.evaluate(async () => {
    const { session } = window.__host;
    const errors = [];
    window.addEventListener("error", (event) => errors.push(event.message));
    session.hanging.edit("mine");
    const modal = document.querySelector("#hp-manage-modal");
    const row = () => Boolean(modal.querySelector(".hp-manage-current"));
    const before = row();
    window.bridge.push([]);
    const until = async (done) => { while (!done()) await new Promise((resolve) => setTimeout(resolve, 0)); };
    await until(() => !row());
    // The end of the fade, however long the steps above took: the row is gone, the dialog says that it is open.
    modal.dispatchEvent(new Event("shown"));
    return { before, after: row(), errors };
  });
  expect(seen).toEqual({ before: true, after: false, errors: [] });
  await expect(manage(page).locator(".hp-manage-empty")).toBeVisible();
});

test("two windows of one browser follow each other", async ({ page, context }) => {
  await open(page, false);
  const other = await context.newPage();
  await open(other, false);
  await page.evaluate(() => window.__host.session.hanging.saveCurrentAs({ name: "Of window one" }));
  await expect.poll(() => menuText(other)).toContain("Of window one");
  expect((await told(other)).map((change) => change[0])).toEqual(["store"]);
  await other.evaluate(() => window.__host.session.hanging.saveCurrentAs({ name: "Of window two" }));
  await expect.poll(() => page.evaluate(() => window.__host.session.hanging.list().map((p) => p.name))).toEqual(["Of window two", "Of window one"]);
  expect((await told(page)).map((change) => change[0])).toEqual(["viewer", "store"]);
});
