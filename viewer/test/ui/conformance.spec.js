const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");

// The conformance suite (src/testing/conformance.js) over the fake storage, and the suite itself: a storage that breaks the
// contract, and a viewer that does, fail the case that says so.

const base = () => process.env.DV_UITEST_BASE;

const run = (page, options, fault) =>
  page.evaluate(
    async ({ root, options, fault }) => {
      const testing = await import(`${root}/src/testing/index.js`);
      const { mount } = await import(`${root}/src/index.js`);
      const host = testing.fakeHost();
      const given = { mount, element: document.getElementById("viewer"), host, ...options };
      const { list, prepare, storage } = host;
      const { open } = storage;
      const faults = {
        listedTooEarly: () => (host.list = (uid, objects, more) => list(uid, objects.slice(0, 2), more)),
        brightened: () => {
          const brighter = (a) => ({ ...a, bytes: new Uint8Array(a.bytes).map((b, i) => (i % 2 ? b : b ^ 1)).buffer });
          host.prepare = (uid, assets) => prepare(uid, assets.map((a) => (a.key.kind === "frames" ? brighter(a) : a)));
        },
        noPrepare: () => delete host.prepare,
        neverPrepared: () => (host.prepare = () => {}),
        carelessStore: () => (storage.study(testing.syntheticStudy(105).studyUid).prepared.careless = true),
        noChanges: () => (storage.open = async (...args) => Object.assign(await open(...args), { changes: async (since) => ({ revision: since }) })),
        silentRevocation: () => (host.revoke = () => {}),
        keptOpen: () => (given.mount = async (...args) => Object.assign(Object.create(await mount(...args)), { close: async () => {} })),
      };
      if (fault) faults[fault]();
      return testing.runConformance(given);
    },
    { root: base(), options, fault },
  );

for (const [id, title] of [
  [1, "layout from headers alone, then images in any order of arrival"],
  [2, "every event lost: the study still completes"],
  [3, "a multi-frame object shown while partial"],
  [4, "prepared and unprepared opening draw identical pixels"],
  [5, "an asset with an old format, content or headerContent is never used"],
  [6, "objects added while open: panes and measurements stay"],
  [7, "revoked clears the viewer and releases every file"],
  [9, "after close() no file is open, and a second mount works"],
]) {
  test(`conformance ${id}: ${title}`, async ({ page }) => {
    test.setTimeout(90000);
    await hostPage(page);
    expect(await run(page, { only: [id] })).toEqual([{ id, title, ok: true }]);
  });
}

for (const [id, what, fault, error] of [
  [1, "a storage that calls a study complete before it is listed whole", "listedTooEarly", /three series/],
  [2, "a storage whose changes() never answers with anything", "noChanges", /the first image/],
  [4, "a store whose frames differ by one grey level", "brightened", /looks the same/],
  [4, "a store that keeps nothing", "neverPrepared", /comes from the prepared store/],
  [5, "a store that gives an asset of other bytes", "carelessStore", /doesn't give the/],
  [7, "a storage that doesn't say that a study was taken back", "silentRevocation", /the element is empty/],
  [9, "a viewer that keeps its study", "keptOpen", /the element is empty/],
]) {
  test(`the suite finds ${what}`, async ({ page }) => {
    await hostPage(page);
    const [result] = await run(page, { only: [id], timeout: 3000 }, fault);
    expect(result).toMatchObject({ id, ok: false, error: expect.stringMatching(error) });
  });
}

test("a host that keeps no prepared assets: the cases about them are told as not checked", async ({ page }) => {
  await hostPage(page);
  const results = await run(page, { only: [4, 5, 7] }, "noPrepare");
  expect(results.map(({ id, ok }) => [id, ok])).toEqual([[4, null], [5, null], [7, true]]);
  for (const { skipped, title } of results.slice(0, 2)) expect(skipped).toBe(`the host has no prepare(). Not checked: ${title}`);
});
