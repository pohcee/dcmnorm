const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// The conformance suite (src/testing/conformance.js) with the viewer, and the suite itself: right storages of all habits pass
// every case; a storage with one fault, and a viewer with one, fail the case that says so and no other. The cases that need no
// viewer are also run in Node, with more faults (conformance-kit.test.js).

const FILE = path.join(__dirname, "../storage-faults.mjs");
const faults = import(FILE);
const base = () => process.env.DV_UITEST_BASE;

// The whole suite, or options.only, in `page`, over a fakeHost() that `fault` or `right` (names in storage-faults.mjs) has changed.
async function run(page, options = {}, { fault, right, viewer } = {}) {
  await hostPage(page, { assets: { "storage-faults.js": fs.readFileSync(FILE, "utf8") } });
  return page.evaluate(
    async ({ root, options, fault, right, viewer }) => {
      const testing = await import(`${root}/src/testing/index.js`);
      const { mount } = await import(`${root}/src/index.js`);
      const { FAULTS, RIGHT } = await import("/host/storage-faults.js");
      const host = testing.fakeHost();
      if (fault) FAULTS[fault].break_(host);
      if (right) RIGHT[right](host);
      const given = { mount, element: document.getElementById("viewer"), host, ...options };
      if (viewer === "keptOpen") given.mount = async (...args) => Object.assign(Object.create(await mount(...args)), { close: async () => {} });
      return testing.runConformance(given);
    },
    { root: base(), options, fault, right, viewer },
  );
}

const all = async (page, options, how) => {
  const { CASES } = await import("../../src/testing/index.js");
  // Case 2 waits for the viewer to ask without an event, 10 s long: beside the others, in a page of its own.
  const ids = CASES.map((c) => c.id).filter((id) => id !== 2);
  const other = await page.context().newPage();
  const [rest, second] = await Promise.all([run(page, { ...options, only: ids }, how), run(other, { ...options, only: [2] }, how)]);
  return [...second, ...rest];
};
const failed = (results) => results.filter((r) => r.ok !== true);

test("the suite over the fake storage: every case is tried and passes, in order", async ({ page }) => {
  test.setTimeout(120000);
  const { CASES } = await import("../../src/testing/index.js");
  expect(await run(page)).toEqual(CASES.map(({ id, title }) => ({ id, title, ok: true })));
});

// The names are needed before the file, an ES module, can be loaded.
const [faulty, right] = fs.readFileSync(FILE, "utf8").split("export const RIGHT").map((text) => [...text.matchAll(/^ {2}"(.+?)": /gm)].map((m) => m[1]));

for (const name of right.slice(1)) {
  test(`a right storage passes every case: ${name}`, async ({ page }) => {
    test.setTimeout(150000);
    const untried = name.startsWith("no event") ? ["events"] : [];
    const wrong = failed(await all(page, {}, { right: name }));
    expect(wrong.filter((r) => !(r.ok === null && untried.includes(r.id)))).toEqual([]);
    expect(wrong.map((r) => r.id)).toEqual(untried);
  });
}

for (const name of faulty) {
  test(`the suite finds: ${name}`, async ({ page, consoleErrors }) => {
    const { FAULTS } = await faults;
    const { CASES } = await import("../../src/testing/index.js");
    const { fails, error, contract, only } = FAULTS[name];
    const seen = (id) => CASES.find((c) => c.id === id).needs.includes("mount");
    test.skip(!!only && !only.some(seen), "in Node: conformance-kit.test.js");
    test.setTimeout(150000);
    consoleErrors.allow(/storage|demand|related|prior/i); // what the viewer says of it
    const results = only ? await run(page, { only, timeout: 8000 }, { fault: name }) : await all(page, { timeout: 8000 }, { fault: name });
    const wrong = failed(results);
    expect(wrong.map((r) => r.id), JSON.stringify(wrong, null, 1)).toEqual(fails);
    if (fails.length === 1) expect(wrong[0].error).toMatch(error);
    if (contract) expect(wrong[0].contract).toMatch(contract);
  });
}

test("a change that no event tells of is found, and said where the viewer had to look by itself", async ({ page }) => {
  const [result] = await run(page, { only: ["removal"] }, { right: "no event comes but that a study is taken back" });
  expect(result).toMatchObject({ ok: true, note: expect.stringMatching(/no event told the viewer/) });
});

test("the suite finds a viewer that keeps its study", async ({ page }) => {
  const [result] = await run(page, { only: [9], timeout: 3000 }, { viewer: "keptOpen" });
  expect(result).toMatchObject({ id: 9, ok: false, error: expect.stringMatching(/the element is empty/) });
});
