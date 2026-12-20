const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// Tiles opened in a pane that waits for its image: what was said of that image goes, and the pane is ready once every tile
// has its picture (docs/viewer-host-contract.md section 9.1, LayoutState).

async function open(page) {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
    const pane = () => window.DV.viewportGrid.controllers[0];
    s.grid = (name) => pane().setTileGrid(name);
    s.images = (from, to) => s.made.stack.slice(from, to).map((o) => o.sop);
    s.seen = () => ({
      state: s.session.layout.get().screens[0].panes[0].state,
      note: pane().$root.find(".viewer-not-here").prop("hidden") === false && pane().$root.find(".viewer-not-here").text(),
      told: s.told,
    });
    s.session.on("layout-changed", (layout) => (s.told = layout.screens[0].panes[0].state));
  });
  await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(40);
}
const seen = (page) => page.evaluate(() => window.__s.seen());
const withdraw = async (page, from, to) => {
  await page.evaluate(([a, b]) => window.__s.images(a, b).forEach((sop) => window.__s.study.withdraw(sop)), [from, to]);
  await expect.poll(() => seen(page)).toMatchObject({ state: "waiting", note: expect.stringContaining("has not arrived yet") });
};
const READY = { state: "ready", note: false, told: "ready" };

for (const gone of [1, 5]) {
  for (const order of ["at once", "one after another", "the last first"]) {
    test(`2x2 over a pane that waits for its image, ${gone} of 5 withdrawn, then back ${order}`, async ({ page }) => {
      await open(page);
      await withdraw(page, 0, gone);
      await page.evaluate(() => window.__s.grid("2x2"));
      await expect.poll(() => seen(page)).toEqual({ state: "waiting", note: false, told: "waiting" });
      await page.evaluate(async ([n, how]) => {
        const s = window.__s;
        const sops = s.images(0, n);
        if (how === "at once") return s.arrive(sops);
        for (const sop of how === "the last first" ? sops.reverse() : sops) await s.arrive(sop);
      }, [gone, order]);
      await expect.poll(() => seen(page)).toEqual(READY);
      await page.evaluate(() => window.__s.grid("1x1"));
      await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(40);
      await expect.poll(() => seen(page)).toEqual(READY);
    });
  }
}

test("back from the tiles to the one image that isn't here: the pane says so again", async ({ page }) => {
  await open(page);
  await withdraw(page, 0, 1);
  await page.evaluate(() => window.__s.grid("2x2"));
  await expect.poll(() => seen(page)).toMatchObject({ state: "waiting", note: false });
  await page.evaluate(() => window.__s.grid("1x1"));
  await expect.poll(() => seen(page)).toMatchObject({ state: "waiting", note: "Image 1 of 5 has not arrived yet" });
});

test("2x2 opened in the turn in which the image is withdrawn", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const [sop] = window.__s.images(0, 1);
    window.__s.study.withdraw(sop);
    window.__s.grid("2x2");
  });
  await page.waitForTimeout(500);
  expect(await seen(page)).toMatchObject({ state: "waiting", note: false });
  await page.evaluate(() => window.__s.arrive(window.__s.images(0, 1)));
  await expect.poll(() => seen(page)).toEqual(READY);
});
