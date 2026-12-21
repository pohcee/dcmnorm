const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");
const { stationPage, openOn, surfacePage, shownIn } = require("./station");

// session.layout and "layout-changed" (docs/viewer-host-contract.md section 8), over the page's own panes and those of
// other screens.

const A1 = "1.2.826.0.1.3680043.10.1512.1";
const A2 = "1.2.826.0.1.3680043.10.1512.2";
const B1 = "1.2.826.0.1.3680043.10.1512.3";
const get = (page) => page.evaluate(() => window.__host.session.layout.get());
const set = (page, state) => page.evaluate((s) => window.__host.session.layout.set(s), state);
const seriesOf = (page, uid) =>
  page.evaluate(
    (study) =>
      globalThis.DV.studyStore.getEntry(study).seriesList.map((s) => ({
        uid: s.seriesInstanceUID,
        sops: s.instances.map((i) => i.sopInstanceUID),
        modality: s.modality || s.Modality,
      })),
    uid,
  );

test("one window: get, set and the event", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(async () => {
    await window.__host.mount();
    window.__events = [];
    window.__off = window.__host.session.on("layout-changed", (state) => window.__events.push(state));
  });
  expect((await get(page)).screens.length).toBeLessThanOrEqual(1);
  await expectImage(page);
  const first = await get(page);
  expect(first.screens).toHaveLength(1);
  expect(first.active).toEqual({ screenId: first.screens[0].screenId, pane: 0 });
  expect(first.protocol.id).toEqual(expect.any(String));
  expect(first.screens[0].panes[0]).toMatchObject({ study: A1, view: expect.any(String), state: "ready" });
  await expect.poll(() => page.evaluate(() => window.__events.at(-1))).toEqual(first);

  const list = await seriesOf(page, A1);
  const many = list.filter((s) => s.sops.length > 2).pop();
  const { screenId } = first.screens[0];
  const asked = {
    screens: [
      {
        screenId,
        rows: 2,
        cols: 2,
        panes: [
          { study: A1, series: many.uid, sop: many.sops[2], view: "stack" },
          { study: A1, series: many.uid, view: "coronal" },
          { view: "stack" },
        ],
      },
    ],
    active: { screenId, pane: 1 },
  };
  const applied = await set(page, asked);
  expect(applied.screens[0]).toMatchObject({ rows: 2, cols: 2 });
  expect(applied.screens[0].panes).toHaveLength(4);
  expect(applied.active).toEqual({ screenId, pane: 1 });
  expect(applied.protocol).toBeUndefined();
  await expect
    .poll(async () => (await get(page)).screens[0].panes, { timeout: 20000 })
    .toMatchObject([
      { study: A1, series: many.uid, sop: many.sops[2], view: "stack", state: "ready" },
      { study: A1, series: many.uid, view: "coronal", state: "ready" },
      { view: "stack", state: "empty" },
      { view: "stack", state: "empty" },
    ]);
  // What get() gave goes back in, unchanged.
  const now = await get(page);
  expect((await set(page, now)).screens).toMatchObject(now.screens.map((s) => ({ rows: s.rows, cols: s.cols })));
  await expect.poll(async () => (await get(page)).screens, { timeout: 20000 }).toEqual(now.screens);
  // The smallest grid there is that holds it.
  expect((await set(page, { screens: [{ screenId, rows: 2, cols: 3, panes: [] }] })).screens[0]).toMatchObject({ rows: 2, cols: 4 });
  // 4x4 is the largest: sixteen panes, and what is larger gets it.
  expect(await page.evaluate(() => window.__host.session.features.includes("layout-4x4"))).toBe(true);
  const sixteen = await set(page, { screens: [{ screenId, rows: 4, cols: 4, panes: [{ study: A1, series: many.uid, view: "stack" }] }] });
  expect(sixteen.screens[0]).toMatchObject({ rows: 4, cols: 4 });
  expect(sixteen.screens[0].panes).toHaveLength(16);
  await expect(page.locator("#viewer .viewport-pane")).toHaveCount(16);
  await expect(page.locator("#viewer .viewport-grid-4x4")).toHaveCount(1);
  expect((await set(page, { screens: [{ screenId, rows: 5, cols: 6, panes: [] }] })).screens[0]).toMatchObject({ rows: 4, cols: 4 });
  // The reader's Layout menu has it too, and its panes are laid out four by four.
  await set(page, { screens: [{ screenId, rows: 1, cols: 1, panes: [] }] });
  await page.locator("#btn-layout-select .dropdown-toggle").click();
  await page.locator('#layout-select-menu [data-layout="4x4"]').click();
  await expect(page.locator("#viewer .viewport-pane")).toHaveCount(16);
  await expect.poll(async () => (await get(page)).screens[0]).toMatchObject({ rows: 4, cols: 4 });
  const boxes = await page.locator("#viewer .viewport-pane").evaluateAll((panes) => panes.map((p) => p.getBoundingClientRect()).map((r) => [Math.round(r.left), Math.round(r.top)]));
  expect(new Set(boxes.map(([x]) => x)).size).toBe(4);
  expect(new Set(boxes.map(([, y]) => y)).size).toBe(4);

  const events = await page.evaluate(() => {
    window.__off();
    return window.__events;
  });
  events.forEach((event, i) => i && expect(event).not.toEqual(events[i - 1]));
  expect(JSON.stringify(events)).not.toMatch(/ALPHA|SYN-A|1970/);
});

test("a pane waits, is ready, has failed", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(async () => {
    const host = window.__host;
    host.a = await host.slow("A");
    host.a.hold("render");
    await host.mount({ source: host.a.source, studyUid: "1.2.826.0.1.3680043.10.1512.1" });
  });
  await expect.poll(async () => (await get(page)).screens[0]?.panes[0]?.state).toBe("waiting");
  await page.evaluate(() => window.__host.a.release("render"));
  await expect.poll(async () => (await get(page)).screens[0].panes[0].state, { timeout: 30000 }).toBe("ready");
  await page.evaluate(() => globalThis.DV.viewportGrid.controllers[0].showLoadFailure("not today"));
  await expect.poll(async () => (await get(page)).screens[0].panes[0].state).toBe("failed");
});

test("protocols by id", async ({ page }) => {
  await hostPage(page);
  await page.evaluate(() => window.__host.open());
  await expectImage(page);
  const applied = await page.evaluate(() => window.__host.session.layout.applyProtocol("builtin:mpr-quad"));
  expect(applied.protocol).toMatchObject({ id: "builtin:mpr-quad", name: expect.any(String) });
  expect(applied.screens[0]).toMatchObject({ rows: 2, cols: 2 });
  await expect
    .poll(async () => (await get(page)).screens[0].panes.map((p) => `${p.view} ${p.state}`).sort(), { timeout: 30000 })
    .toEqual(["axial ready", "coronal ready", "sagittal ready", "stack ready"]);
  const error = await page.evaluate(() => window.__host.session.layout.applyProtocol("nobody's").catch((e) => `${e.name}: ${e.message}`));
  expect(error).toMatch(/nobody's/);
});

test("after close(): set and applyProtocol reject, get has no screens", async ({ page }) => {
  await hostPage(page);
  const out = await page.evaluate(async () => {
    const host = window.__host;
    host.a = await host.slow("A");
    host.a.hold("metadata");
    const session = await host.mount({ source: host.a.source, studyUid: "1.2.826.0.1.3680043.10.1512.1" });
    const waits = session.layout.set({ screens: [] }).catch((e) => e.name);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await session.close();
    const late = await session.layout.applyProtocol("builtin:mpr-quad").catch((e) => e.name);
    return [await waits, late, session.layout.get().screens];
  });
  expect(out).toEqual(["AbortError", "AbortError", []]);
});

test("several screens, and never another patient", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  await expect.poll(async () => (await shownIn(two)).image, { timeout: 30000 }).toBe(true);
  const state = await get(page);
  expect(state.screens.map((s) => s.screenId)).toEqual(["desk", "2"]);
  const [series] = await seriesOf(page, A1);
  const applied = await set(page, {
    screens: [
      { screenId: "2", rows: 1, cols: 2, panes: [{ study: A1, series: series.uid, view: "stack" }, { study: B1, series: `${B1}.1`, view: "stack" }] },
      { screenId: "9", rows: 1, cols: 1, panes: [] },
    ],
    active: { screenId: "2", pane: 0 },
  });
  expect(applied.active).toEqual({ screenId: "2", pane: 0 });
  expect(applied.screens.map((s) => [s.screenId, s.rows, s.cols])).toEqual([["desk", state.screens[0].rows, state.screens[0].cols], ["2", 1, 2]]);
  expect(applied.screens[1].panes[0]).toMatchObject({ study: A1, series: series.uid });
  expect(applied.screens[1].panes[1].study).toBeUndefined();
  expect(applied.screens[1].panes[1].state).toBe("failed");
  void A2;
});
