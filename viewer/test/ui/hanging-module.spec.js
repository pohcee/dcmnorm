const { test, expect } = require("./fixtures");
const { repoFile, openFiles } = require("./write-helpers");

// The headless hanging module (docs/viewer.md "Preparing a study without a viewer") in a module worker, where there is
// no DOM and the viewer's plain scripts run as strict ES modules. Node runs the same vectors (test/plan-open.test.js,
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
      for (const { name, current, related, prior } of vectors.priors) {
        const row = hanging.selectPrior(current, related);
        if ((row ? row.studyInstanceUID : null) !== prior) wrong.push("priors: " + name);
      }
      postMessage({
        exports: Object.keys(hanging).sort(),
        dom: typeof document,
        ran: vectors.planOpen.length + vectors.priors.length,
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
  await page.goto(`${process.env.DV_UITEST_WEB}/src/hanging/vectors.json`);
  const result = await inWorker(page);
  expect(result.exports).toEqual(["describe", "planOpen", "selectPrior", "selectProtocol", "validate"]);
  expect(result.dom).toBe("undefined");
  expect(result.ran).toBeGreaterThan(15);
  expect(result.wrong).toEqual([]);
});

test("the viewer's own page gets no global of the headless module", async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  const names = ["DVStudyStoreApi", "DVHangingRules", "STUDY_STORE_API", "HP_RULES"];
  // Indirect eval: a script's top-level const is no property of window.
  const found = await page.evaluate((list) => list.filter((n) => (0, eval)(`typeof ${n}`) !== "undefined"), names);
  expect(found).toEqual([]);
  expect(await page.evaluate(() => (0, eval)("typeof planSections"))).toBe("function");
});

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
