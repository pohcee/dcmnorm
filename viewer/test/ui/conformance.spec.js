const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// The conformance suite (src/testing/conformance.js) with the viewer, and the suite itself: every right storage passes the cases
// that its habit can touch, and every fault that the viewer is needed to find fails its case. The cases that ask the storage
// alone are tried with all their faults in Node (conformance-kit.test.js). DV_CONFORMANCE=all: every right storage and every
// fault over every case, a fault failing its own and no other (docs/viewer.md).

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
      if (right) RIGHT[right].make(host);
      const given = { mount, element: document.getElementById("viewer"), host, ...options };
      if (viewer === "keptOpen") given.mount = async (...args) => Object.assign(Object.create(await mount(...args)), { close: async () => {} });
      return testing.runConformance(given);
    },
    { root: base(), options, fault, right, viewer },
  );
}

// Every case that is worth its time, in two pages side by side: their order doesn't matter, each has a study of its own.
const EVERYTHING = process.env.DV_CONFORMANCE === "all";
const all = async (page, options, how, { asks, about } = {}) => {
  const { CASES } = await import("../../src/testing/index.js");
  // Case 2 waits for the viewer to ask without an event, 10 s long.
  const ids = CASES.filter((c) => c.id !== 2 && (EVERYTHING || !about || (about === "seen" ? seen(c) : about.includes(c.id)))).map((c) => c.id);
  const parts = [ids.filter((id, i) => i % 2 === 0), ids.filter((id, i) => i % 2 === 1)];
  if (asks || EVERYTHING) parts.push([2]);
  const pages = [page, ...(await Promise.all(parts.slice(1).map(() => page.context().newPage())))];
  const results = (await Promise.all(parts.map((only, i) => run(pages[i], { ...options, only }, how)))).flat();
  return CASES.flatMap((c) => results.filter((r) => r.id === c.id));
};
const seen = (c) => c.needs.includes("mount");
const failed = (results) => results.filter((r) => r.ok !== true);

// The names are needed before the file, an ES module, can be loaded.
const [faulty, right] = fs.readFileSync(FILE, "utf8").split("export const RIGHT").map((text) => [...text.matchAll(/^ {2}"(.+?)": \{/gm)].map((m) => m[1]));

test.beforeEach(() => {
  test.skip(!!process.env.DV_UITEST_SITE, "src/testing is not a part of a built site");
});

for (const name of right) {
  test(`a right storage passes every case: ${name}`, async ({ page }) => {
    const { asks = name === right[0], about = name === right[0] ? undefined : "seen", untried = [] } = (await faults).RIGHT[name];
    test.setTimeout(150000);
    const results = await all(page, {}, { right: name }, { asks, about });
    const wrong = failed(results);
    expect(wrong.filter((r) => !(r.ok === null && untried.includes(r.id)))).toEqual([]);
    expect(wrong.map((r) => r.id)).toEqual(untried.filter((id) => results.some((r) => r.id === id)));
  });
}

for (const name of faulty) {
  test(`the suite finds: ${name}`, async ({ page, consoleErrors }) => {
    const { FAULTS } = await faults;
    const { CASES } = await import("../../src/testing/index.js");
    const { fails, also = [], error, contract, only, asks } = FAULTS[name];
    const shown = (ids) => CASES.filter(seen).some((c) => ids.includes(c.id));
    test.skip(only ? !shown(only) : !EVERYTHING && !shown(fails), "in Node: conformance-kit.test.js");
    const alone = only || (EVERYTHING ? null : fails);
    // What has to fail is waited for to the end: no longer than needed. In case 2 the viewer asks by itself, every 5 s.
    const timeout = EVERYTHING || fails.includes(2) ? 8000 : 4000;
    test.setTimeout(150000);
    consoleErrors.allow(/storage|demand|related|prior/i); // what the viewer says of it
    const how = { fault: name };
    const results = alone ? await run(page, { only: alone, timeout }, how) : await all(page, { timeout }, how, { asks });
    const wrong = failed(results);
    const expected = alone ? fails : CASES.map((c) => c.id).filter((id) => fails.includes(id) || also.includes(id));
    expect(wrong.map((r) => r.id), JSON.stringify(wrong, null, 1)).toEqual(expected);
    if (fails.length === 1) expect(wrong.find((r) => r.id === fails[0]).error).toMatch(error);
    if (contract) expect(wrong.at(-1).contract).toMatch(contract);
  });
}

test("a change that no event tells of is found, and said where the viewer had to look by itself", async ({ page }) => {
  const [result] = await run(page, { only: ["removal"] }, { right: "no event comes but that a study is taken back" });
  expect(result).toMatchObject({ ok: true, note: expect.stringMatching(/no event told the viewer/) });
});

test("a prepared store that answers late passes case 4, and the result says which frames were read from their files", async ({ page }) => {
  test.setTimeout(150000);
  const [result] = await run(page, { only: [4] }, { right: "its prepared store answers after 1.5 s" });
  expect(result).toMatchObject({ ok: true, note: expect.stringMatching(/were read from their files: the prepared store didn't give them within a second/) });
});

test("a disk that takes longer than a second to open a prepared asset's file: the cases about them pass", async ({ page }) => {
  test.setTimeout(150000);
  await page.addInitScript(() => {
    const { getFile } = FileSystemFileHandle.prototype;
    FileSystemFileHandle.prototype.getFile = async function () {
      if (/^(prepared|stale)-/.test(this.name)) await new Promise((resolve) => setTimeout(resolve, 1500));
      return getFile.call(this);
    };
  });
  const results = await run(page, { only: [4, 5] });
  expect(failed(results)).toEqual([]);
  // The delay was there.
  expect(results.find((r) => r.id === 4).note).toMatch(/were read from their files: the prepared store didn't give them within a second/);
});

// The viewer asks for an image twice, a few ms apart. Here the first image's frames are late, and the time for which the store is
// left alone then is over as soon as those of another one were passed over: that one's first request is answered from the file,
// its second from the store.
test("an image that a slow store missed at first and gave a moment later passes case 4", async ({ page }) => {
  test.setTimeout(150000);
  await page.addInitScript(() => {
    const { now } = Date;
    const missed = () => {
      const { studySource } = globalThis.DV || {};
      return ((studySource && studySource.preparedPassedOver) || []).filter(({ kind }) => kind === "frames").length;
    };
    let ahead = 0;
    Date.now = () => {
      ahead = Math.max(ahead, 6000 * (missed() - 1));
      return now() + ahead;
    };
  });
  const [result] = await run(page, { only: [4] }, { right: "its prepared store gives the first frames after 1.5 s" });
  expect(result).toMatchObject({ id: 4, ok: true, note: expect.stringMatching(/were read from their files/) });
});

test("the suite finds a viewer that keeps its study", async ({ page }) => {
  const [result] = await run(page, { only: [9], timeout: 3000 }, { viewer: "keptOpen" });
  expect(result).toMatchObject({ id: 9, ok: false, error: expect.stringMatching(/the element is empty/) });
});
