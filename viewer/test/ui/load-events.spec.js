const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");
const { storagePage } = require("./storage-page");

// What the session tells of how far the study has come (docs/viewer.md "Events"), and what is on the screen at that moment.

const NAMES = ["study-opening", "study-laid-out", "first-image", "layout-ready", "study-complete", "study-incomplete", "study-changed"];

// Listens before `opened`: window.__told is [name, detail, the levels of the panes then].
const listen = (page) =>
  page.evaluate(async (names) => {
    const s = window.__s;
    const { mount } = await import(`${window.__base}/src/index.js`);
    window.__told = [];
    s.session = await mount(document.getElementById("viewer"), { storage: s.storage, studyUid: s.made.studyUid });
    for (const name of names) {
      s.session.on(name, () => {
        throw new Error("a host's mistake");
      });
      s.session.on(name, (detail) => window.__told.push([name, detail, Array.from({ length: s.panes() }, (_, i) => s.level(i))]));
    }
    await s.session.opened;
  }, NAMES);
const told = (page, name) => page.evaluate((n) => window.__told.filter(([is]) => !n || is === n), name);
const names = async (page) => (await told(page)).map(([name]) => name);

test.beforeEach(async ({ page }) => {
  await page.addInitScript((base) => {
    window.__base = base;
  }, process.env.DV_UITEST_BASE);
});

test("a study that arrives: each stage is told once it is so, with UIDs, counts and times only", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/a host.s mistake/);
  await storagePage(page);
  await listen(page);
  await expect.poll(() => names(page)).toEqual(["study-opening", "study-laid-out"]);
  await page.waitForTimeout(500);
  expect(await names(page)).toEqual(["study-opening", "study-laid-out"]);
  const uid = await page.evaluate(() => window.__s.made.studyUid);
  expect((await told(page, "study-opening"))[0][1]).toEqual({ study: uid, prepared: 0, source: 0, waited: 0 });
  // One image after the other: the first one that is shown, then every pane.
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[0].sop));
  await expect.poll(async () => (await told(page, "first-image")).length).toBe(1);
  const [, first, levels] = (await told(page, "first-image"))[0];
  expect(levels.filter((n) => n !== null).length).toBeGreaterThan(0);
  expect(first).toMatchObject({ study: uid, prepared: 0, source: 1, waited: 1 });
  expect(first.ms).toBeGreaterThan(400);
  await page.evaluate(() => window.__s.arrive(window.__s.made.objects.slice(1).map((o) => o.sop)));
  await expect.poll(async () => (await told(page, "study-complete")).length).toBe(1);
  await expect.poll(async () => (await told(page, "layout-ready")).length).toBe(1);
  const [, ready, all] = (await told(page, "layout-ready"))[0];
  expect(all.every((n) => n !== null)).toBe(true);
  expect(ready.ms).toBeGreaterThanOrEqual(first.ms);
  expect((await told(page, "study-complete"))[0][1]).toMatchObject({ study: uid, instances: await page.evaluate(() => window.__s.made.objects.length) });
  expect((await names(page)).length).toBe(5);
  expect(JSON.stringify(await told(page))).not.toContain("SYNTHETIC");
  // Who comes late hears it too.
  const late = await page.evaluate(() => new Promise((resolve) => window.__s.session.on("layout-ready", resolve)));
  expect(late).toEqual(ready);
});

test("a failure, another image, other bytes: told as they are", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/a host.s mistake/);
  await storagePage(page);
  await listen(page);
  const { stack } = await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.slice(1).map((o) => o.sop));
    s.study.fail(s.made.stack[0].sop, { message: "SYNTHETIC^TEXT of the host" });
    return { stack: s.made.stack.map((o) => o.sop) };
  });
  await expect.poll(async () => (await told(page, "study-incomplete")).map(([, d]) => d.failed)).toEqual([[stack[0]]]);
  expect(await told(page, "layout-ready")).toEqual([]);
  await page.evaluate(async () => {
    const s = window.__s;
    const { studyUid: study, stack } = s.made;
    const extra = s.synthetic.syntheticImage({ study, series: stack[0].series, sop: `${stack[0].series}.99`, levels: [222], number: 99 });
    s.study.list([extra]);
    await s.arrive([stack[0].sop, extra.sop]);
  });
  await expect.poll(async () => (await told(page, "study-complete")).length).toBe(1);
  await expect.poll(async () => (await told(page, "layout-ready")).length).toBe(1);
  expect((await told(page, "study-changed")).map(([, { added, replaced }]) => [added, replaced])).toEqual([[1, 0]]);
  await page.evaluate(async () => {
    const s = window.__s;
    const other = s.synthetic.syntheticImage({ ...s.made.stack[0], levels: [180], number: 1 });
    s.study.replace(other);
    await s.arrive(other.sop);
  });
  await expect.poll(async () => (await told(page, "study-changed")).map(([, { added, replaced }]) => [added, replaced])).toEqual([[1, 0], [0, 1]]);
  await expect.poll(async () => (await told(page, "study-complete")).length).toBe(2);
  expect(JSON.stringify(await told(page))).not.toContain("SYNTHETIC");
  await page.evaluate(() => window.__s.session.close());
});

test("files that are opened without a storage: the same events, without the counts", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(async (wanted) => {
    const host = window.__host;
    window.__told = [];
    await host.mount();
    for (const name of wanted) host.session.on(name, (detail) => window.__told.push([name, detail]));
    await host.session.opened;
  }, NAMES);
  await expect.poll(() => names(page), { timeout: 30000 }).toEqual(expect.arrayContaining(["study-opening", "study-laid-out", "study-complete", "first-image", "layout-ready"]));
  for (const [, detail] of await told(page)) expect(Object.keys(detail)).not.toContain("prepared");
  await page.evaluate(() => window.__host.session.close());
});
