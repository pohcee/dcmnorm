const { test, expect } = require("./fixtures");

// The headless hanging module (docs/viewer.md "Preparing a study without a viewer") in a module worker, where there is no
// DOM and the viewer's plain scripts run as strict ES modules. Node runs the same vectors (test/plan-open.test.js,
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
