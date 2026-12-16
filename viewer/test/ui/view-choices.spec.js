const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// Several views chosen of one pane within one turn, as a host's code can: the last one counts, whether the series is all
// here or not (docs/viewer-host-contract.md section 9.1, LayoutState). Every pane is a new one that has shown no plane.

async function open(page) {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open();
    const pane = () => window.DV.viewportGrid.controllers[0];
    s.choose = (view) => {
      if (view === "stack") pane().exitMpr();
      else if (view === "rotate") pane().mprController.rotate(5, 0);
      else if (view === "2x2" || view === "1x1") pane().setTileGrid(view);
      else void pane().setMprView(view);
    };
    s.seen = () => {
      const { view, state } = s.session.layout.get().screens[0].panes[0];
      return { view, state, level: s.level(0) !== null, badge: !!pane().$root.find(".hud-quality").filter((_, el) => getComputedStyle(el).visibility !== "hidden" && el.getClientRects().length).length };
    };
  });
  await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(40);
  // The volume that is made in the background is here.
  await expect.poll(() => page.evaluate(() => !!window.DV.viewportGrid.controllers[0].mprController._residentVolumeSeriesUid)).toBe(true);
}
const seen = (page) => page.evaluate(() => window.__s.seen());
const SHOWN = { state: "ready", level: true, badge: true };
const AWAITED = { state: "waiting", level: false, badge: false };

const CHOICES = [
  ["3d", "coronal"],
  ["3d", "sagittal", "3d", "axial"],
  ["coronal", "3d", "sagittal", "rotate"],
  ["axial", "stack", "3d", "axial"],
  ["3d", "coronal", "3d"],
  ["sagittal", "3d", "stack"],
  ["3d", "stack", "coronal"],
];
for (const choices of CHOICES) {
  const last = { rotate: "oblique" }[choices.at(-1)] || choices.at(-1);
  // A drag that turns a plane is nothing while there is no plane to see: the one that was chosen stays.
  const awaited = last === "oblique" ? choices.at(-2) : last;

  test(`${choices.join(", ")} in one turn, with every image here: ${last}`, async ({ page }) => {
    await open(page);
    await page.evaluate((list) => list.forEach(window.__s.choose), choices);
    await expect.poll(() => seen(page)).toEqual({ view: last, ...SHOWN });
    await page.waitForTimeout(300);
    expect(await seen(page)).toEqual({ view: last, ...SHOWN });
  });

  test(`${choices.join(", ")} in one turn, with one image withdrawn: ${awaited}, once it is back`, async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[3].sop));
    await expect.poll(() => page.evaluate(() => window.__s.missing(0))).toContain("4 of 5");
    await page.evaluate((list) => list.forEach(window.__s.choose), choices);
    // The stack's own image is here.
    const want = last === "stack" ? SHOWN : AWAITED;
    await expect.poll(() => seen(page)).toEqual({ view: awaited, ...want });
    await page.waitForTimeout(300);
    expect(await seen(page)).toEqual({ view: awaited, ...want });
    await page.evaluate(() => window.__s.arrive(window.__s.made.stack[3].sop));
    await expect.poll(() => seen(page)).toEqual({ view: awaited, ...SHOWN });
  });
}

for (const isHere of [true, false]) {
  test(`layout.set() twice in one turn, 3D and then a plane${isHere ? "" : ", with one image withdrawn"}: the plane`, async ({ page }) => {
    await open(page);
    if (!isHere) {
      await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[3].sop));
      await expect.poll(() => page.evaluate(() => window.__s.missing(0))).toContain("4 of 5");
    }
    await page.evaluate(() => {
      const { layout } = window.__s.session;
      const now = layout.get();
      const as = (view) => ({ ...now, screens: now.screens.map((screen) => ({ ...screen, panes: screen.panes.map((pane) => ({ ...pane, view })) })) });
      void layout.set(as("3d"));
      void layout.set(as("coronal"));
    });
    const want = { view: "coronal", ...(isHere ? SHOWN : AWAITED) };
    await expect.poll(() => seen(page)).toEqual(want);
    await page.waitForTimeout(300);
    expect(await seen(page)).toEqual(want);
    if (isHere) return;
    await page.evaluate(() => window.__s.arrive(window.__s.made.stack[3].sop));
    await expect.poll(() => seen(page)).toEqual({ view: "coronal", ...SHOWN });
  });
}

// The study's details are read again after a change: that is no reason to hang a study that a host has laid out.
for (const change of ["withdrawn", "corrected", "arrived"]) {
  test(`a layout that the host has set stays as it is when an image is ${change}`, async ({ page }) => {
    await open(page);
    const at = await page.evaluate(() => window.__s.made.stack[3].sop);
    if (change === "arrived") await page.evaluate((sop) => window.__s.study.withdraw(sop), at);
    const layout = await page.evaluate(async () => {
      const { layout: l } = window.__s.session;
      const now = l.get();
      const pane = now.screens[0].panes[0];
      await l.set({ ...now, screens: [{ screenId: now.screens[0].screenId, rows: 2, cols: 2, panes: [null, pane, null, pane] }] });
      return l.get();
    });
    expect(layout.screens[0].panes.map((p) => !!p.series)).toEqual([false, true, false, true]);
    await page.evaluate(([how, sop]) => {
      const s = window.__s;
      if (how === "withdrawn") s.study.withdraw(sop);
      else if (how === "arrived") return s.arrive(sop);
      else {
        for (const o of s.made.objects) s.study.header(o.sop, { ...o.header, "00100020": { vr: "LO", Value: ["NEW-11"] } });
        s.study.describe({ patientId: "NEW-11" });
      }
    }, [change, at]);
    await page.waitForTimeout(800);
    const shape = (l) => l.screens.map((s) => ({ rows: s.rows, cols: s.cols, panes: s.panes.map((p) => [p.series, p.view]) }));
    expect(shape(await page.evaluate(() => window.__s.session.layout.get()))).toEqual(shape(layout));
  });
}
