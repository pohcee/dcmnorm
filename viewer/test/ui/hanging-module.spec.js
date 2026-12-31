const { test, expect } = require("./fixtures");
const { repoFile, openFiles } = require("./write-helpers");
const { hostPage, expectImage } = require("./host-page");

// The headless hanging module (docs/viewer.md "What to fetch first, without a viewer") in a module worker, where there
// is no DOM and the viewer's plain scripts run as strict ES modules. Node runs the same vectors (test/plan-open.test.js,
// test/hanging-spine.test.js).

const inWorker = (page) =>
  page.evaluate(async (origin) => {
    const code = `
      import * as hanging from "${origin}/src/hanging/index.js";
      const vectors = await (await fetch("${origin}/src/hanging/vectors.json")).json();
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const wrong = [];
      for (const { name, input, output } of vectors.planOpen) {
        if (!same(hanging.planOpen(input), output)) wrong.push("planOpen: " + name);
      }
      for (const { name, current, related, priors, prior } of vectors.priors) {
        const row = hanging.selectPrior(current, related, priors);
        if ((row ? row.studyInstanceUID : null) !== prior) wrong.push("priors: " + name);
      }
      for (const { name, current, prior, priors, relevance } of vectors.relevance) {
        if (hanging.priorRelevance(current, prior, priors) !== relevance) wrong.push("relevance: " + name);
      }
      postMessage({
        exports: Object.keys(hanging).sort(),
        hasVolumes: hanging.FEATURES.includes("mpr-volumes"),
        dom: typeof document,
        ran: vectors.planOpen.length + vectors.priors.length + vectors.relevance.length,
        wrong,
      });`;
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const worker = new Worker(url, { type: "module" });
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = (e) => reject(new Error(e.message || "the worker did not load"));
      });
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  }, process.env.DV_UITEST_WEB);

test("the headless hanging module answers its vectors in a worker, without a DOM", async ({ page }) => {
  test.skip(!!process.env.DV_UITEST_SITE, "src/hanging is not a part of a built site");
  await page.goto(`${process.env.DV_UITEST_WEB}/src/hanging/vectors.json`);
  const result = await inWorker(page);
  expect(result.exports).toEqual([
    "FEATURES",
    "describe",
    "planOpen",
    "priorRelevance",
    "selectPrior",
    "selectProtocol",
    "validate",
  ]);
  expect(result.hasVolumes).toBe(true); // a worker asks it, with no document to load the viewer in
  expect(result.dom).toBe("undefined");
  expect(result.ran).toBeGreaterThan(15);
  expect(result.wrong).toEqual([]);
});

test("the viewer's own page gets no global of the headless module", async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await expect.poll(() => page.evaluate(() => typeof (globalThis.DV || {}).planSections)).toBe("function");
  const names = ["DVStudyStoreApi", "DVHangingRules", "planSections"];
  // Indirect eval: a script's top-level const is no property of window.
  const found = await page.evaluate((list) => list.filter((n) => (0, eval)(`typeof ${n}`) !== "undefined"), names);
  expect(found).toEqual([]);
});

test("the headless module on a page with an open viewer: both work, the viewer keeps its own names", async ({
  page,
}) => {
  test.skip(!!process.env.DV_UITEST_SITE, "src/hanging is not a part of a built site");
  await hostPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  const result = await page.evaluate(async () => {
    const { DV, __host } = window;
    const before = { ...DV };
    const root = __host.module.replace(/index\.js$/, "hanging/");
    const hanging = await import(`${root}index.js`);
    const vectors = await (await fetch(`${root}vectors.json`)).json();
    return {
      ran: vectors.planOpen.length,
      wrong: vectors.planOpen.filter((v) => JSON.stringify(hanging.planOpen(v.input)) !== JSON.stringify(v.output))
        .length,
      known: typeof DV.StudyStore,
      changed: [...new Set([...Object.keys(before), ...Object.keys(DV)])].filter((name) => DV[name] !== before[name]),
    };
  });
  expect(result.ran).toBeGreaterThan(3);
  expect(result).toMatchObject({ wrong: 0, known: "function", changed: [] });
});

// A host's protocol store, whose answers come when the test says so.
const ownStore = (page) =>
  page.evaluate(() => {
    window.__answers = [];
    const protocol = {
      id: "p1",
      name: "FIRST READER",
      match: { modalities: ["CT"] },
      scope: "personal",
      enabled: true,
      auto: false,
      layout: "1x1",
      panes: [{ study: "current" }],
      version: 1,
    };
    const later = (value) => new Promise((resolve) => window.__answers.push(() => resolve(value)));
    window.__protocolStore = {
      load: async () => [protocol],
      list: () => [protocol],
      on: () => () => {},
      refresh: async () => {},
      save: (given) => later({ ...given, id: "p2" }),
      update: () => later(protocol),
    };
    return window.__host.open({ plugins: { protocolStore: window.__protocolStore } });
  });

async function chooseInMenu(page, text) {
  await page.locator("#viewer #btn-protocol-select button").first().click();
  await page.locator("#viewer #protocol-select-menu").getByText(text).click();
}

for (const [what, ask] of [
  [
    "saving a protocol",
    async (page) => {
      await chooseInMenu(page, "Save current layout as my protocol");
      await page.locator("#hp-save-name").fill("FIRST READER");
      await page.locator(".hp-save-ok").click();
    },
  ],
  [
    "changing one in Manage my protocols",
    async (page) => {
      await chooseInMenu(page, "Manage my protocols");
      await page.locator(".hp-manage-auto input").check();
    },
  ],
]) {
  test(`closed while the host's store is still ${what}: nothing of it in the next session`, async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await hostPage(page);
    await ownStore(page);
    await expectImage(page);
    await ask(page);
    await expect.poll(() => page.evaluate(() => window.__answers.length)).toBe(1);
    await page.evaluate(async () => {
      await window.__host.session.close();
      await window.__host.open({ patient: "B" });
    });
    await expectImage(page);
    await page.evaluate(() => {
      window.__records = [];
      // The next session's elements of these names, and the page outside of the viewer.
      const watch = (el, options) =>
        new MutationObserver((records) => window.__records.push(...records.map((r) => r.target.id || "page"))).observe(
          el,
          { childList: true, ...options },
        );
      const deep = { subtree: true, attributes: true, characterData: true };
      watch(document.querySelector("#viewer #protocol-select-menu"), deep);
      watch(document.querySelector("#viewer #status-text"), deep);
      watch(document.body, {});
      window.__answers.forEach((answer) => answer());
    });
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__records)).toEqual([]);
    await expect(page.locator("#viewer")).not.toContainText("FIRST READER");
    expect(errors).toEqual([]);
  });
}

test("a damaged protocol isn't in the Protocol menu, and Manage my protocols shows it to be deleted", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (window.localStorage.getItem("dv-hanging-protocols:local")) return;
    const protocol = (id, name, match) => ({
      id,
      name,
      match,
      scope: "personal",
      enabled: true,
      auto: true,
      layout: "1x1",
      panes: [{ study: "current" }],
      version: 1,
    });
    window.localStorage.setItem(
      "dv-hanging-protocols:local",
      JSON.stringify([
        protocol("p1", "Text for a list", { modalities: "CT" }),
        protocol("p2", "Number for a list", { bodyParts: 7, descriptions: { a: 1 } }),
        protocol("p3", "Sound", { modalities: ["CT"] }),
      ]),
    );
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, repoFile("ct.dcm"));
  await page.locator("#btn-protocol-select button").first().click();
  const menu = page.locator("#protocol-select-menu");
  await expect(menu.getByText("Sound")).toBeVisible();
  await expect(menu.getByText("for a list")).toHaveCount(0);
  await menu.getByText("Manage my protocols...").click();
  const rows = page.locator(".hp-manage-row");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Damaged, never used");
  await expect(rows.nth(1)).toContainText("Damaged, never used");
  await expect(rows.nth(2)).toContainText("CT, layout 1x1");
  for (const left of [2, 1]) {
    await rows.nth(0).locator(".hp-manage-delete").click();
    await rows.nth(0).locator(".hp-manage-delete-ok").click();
    await expect(rows).toHaveCount(left);
  }
  await expect(rows).toContainText("Sound");
});
