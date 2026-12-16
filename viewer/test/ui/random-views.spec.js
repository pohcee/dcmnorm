const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");

// Random steps of a reader, a host and its storage, over two screens: after each, every pane says what it shows
// (session.layout, its event and the page agree), shows what the storage has now and nothing else, and has the view that
// was chosen last. DV_SEEDS="1-20" runs other seeds; a failure names its seed and its steps.

// These found faults when the test was written.
const SEEDS = (() => {
  const [from, to = from] = (process.env.DV_SEEDS || "").split("-").map(Number);
  return from ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : [9, 13, 14];
})();
const STEPS = 25;
const LATE = "the event is behind layout.get()";

function random(seed) {
  let a = seed * 0x9e3779b1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const chooser = (seed) => {
  const next = random(seed);
  return { next, of: (list) => list[Math.floor(next() * list.length)] };
};

async function twoScreens(page, { prepared = false } = {}) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await storagePage(page);
  await addStation(page, { screens: ["2"] });
  await page.evaluate(
    async ([root, isPrepared, late]) => {
      const s = window.__s;
      await s.arrive(s.made.objects.map((o) => o.sop));
      const { viewerPage } = await import(`${root}/src/testing/page.js`);
      if (isPrepared) {
        const { createPreparer } = await import(`${root}/src/prepare/index.js`);
        const preparer = createPreparer({ workers: 2 });
        const handle = await s.storage.open(s.made.studyUid);
        const { instances, listing } = s.study.snapshot();
        const headers = instances.map(({ sop }) => ({ sop, dicom: s.kinds[sop].header }));
        for (const item of preparer.plan(instances, headers, listing)) s.study.prepared.add(...(await preparer.run(item, { handle })));
        handle.close();
        preparer.close();
      }
      await s.open({ station: window.__station.host });
      const grid = window.DV.viewportGrid;
      // What the storage has: sop -> {is: "here" | "withdrawn" | "failed", levels}.
      s.has = new Map(s.made.objects.map((o) => [o.sop, { is: "here", levels: o.levels }]));
      s.stackOf = s.made.stack.map((o) => o.sop);
      s.told = null;
      s.session.on("layout-changed", (layout) => (s.told = JSON.stringify(layout.screens)));
      s.paneOn = (screen) => grid.controllers.find((c) => (c.surfaceId === "main") === (screen === "main") && c.$root[0].getClientRects().length);
      s.put = (pane, series) => grid.activateSeriesInPane(grid.controllers.indexOf(pane), s.made.studyUid, series);
      s.choose = (pane, view) => {
        if (view === "stack" || view === "2x2") {
          if (pane.mprController.active) pane.exitMpr();
          pane.setTileGrid(view === "stack" ? "1x1" : "2x2");
        } else if (view === "rotate") pane.mprController.rotate(5, 0);
        else void pane.setMprView(view);
      };
      s.change = async (kind, sop, level) => {
        const of = s.has.get(sop);
        if (kind === "withdraw") s.study.withdraw(sop);
        else if (kind === "fail") s.study.fail(sop, { message: "the archive refused it" });
        else {
          if (kind === "replace") {
            const { study, series, header } = s.kinds[sop];
            const [number, seriesNumber] = ["00200013", "00200011"].map((tag) => Number(header[tag].Value[0]));
            of.levels = of.levels.map((_, i) => level + i);
            s.study.replace(s.synthetic.syntheticImage({ study, series, sop, number, seriesNumber, levels: of.levels }));
          }
          await s.study.arrive(sop);
        }
        of.is = { withdraw: "withdrawn", fail: "failed" }[kind] || "here";
      };
      // Each pane that can be seen: what it says, what it should say, what it shows.
      s.look = () => {
        const layout = s.session.layout.get();
        const wrong = [];
        if (s.told && s.told !== JSON.stringify(layout.screens)) wrong.push(late);
        const panes = [];
        for (const screen of layout.screens) {
          const isMain = screen.screenId !== "2";
          const own = grid.controllers.filter((c) => (c.surfaceId === "main") === isMain);
          screen.panes.forEach((pane, i) => {
            const c = own[i];
            if (!c || !c.$root[0].getClientRects().length) return;
            const root = c.$root[0];
            const read = viewerPage({ querySelectorAll: (what) => (what === ".viewport-pane" ? [root] : root.querySelectorAll(what)), querySelector: (what) => root.querySelector(what), ownerDocument: root.ownerDocument });
            const at = `${screen.screenId}/${i} ${pane.view} ${pane.state}`;
            panes.push({ at, view: pane.view, series: pane.series });
            const level = read.level(0);
            const note = read.note(0);
            const badge = !!root.querySelector(".hud-quality").getClientRects().length && root.ownerDocument.defaultView.getComputedStyle(root.querySelector(".hud-quality")).visibility !== "hidden";
            if (!pane.series) {
              if (level !== null || badge) wrong.push(`${at}: an empty pane shows something`);
              return;
            }
            const of = (sops) => sops.map((sop) => s.has.get(sop).is);
            const inSeries = [...s.has.keys()].filter((sop) => s.kinds[sop].series === pane.series);
            let states;
            let want = null;
            if (pane.view === "stack") {
              states = of([pane.sop]);
              want = s.has.get(pane.sop).levels[pane.frame || 0];
            } else if (pane.view === "tiles") {
              const first = Math.min(inSeries.indexOf(pane.sop), Math.max(0, inSeries.length - 4));
              states = of(inSeries.slice(first, first + 4));
            } else states = of(inSeries);
            const state = states.includes("failed") ? "failed" : states.includes("withdrawn") ? "waiting" : "ready";
            if (pane.state !== state && !(state === "failed" && pane.state === "waiting" && states.includes("withdrawn"))) wrong.push(`${at}: should be ${state} (${states})`);
            if (pane.state === "ready" && note) wrong.push(`${at}: ready, and says "${note}"`);
            if (pane.view === "stack" && pane.state !== "ready" && !note) wrong.push(`${at}: says nothing`);
            if (pane.view === "tiles") return;
            if (badge !== (pane.state === "ready")) wrong.push(`${at}: badge ${badge}`);
            if ((level !== null) !== (pane.state === "ready")) wrong.push(`${at}: level ${level}`);
            else if (want !== null && level !== null && Math.abs(level - want) > 2) wrong.push(`${at}: level ${level}, not ${want}`);
          });
        }
        return { wrong, panes };
      };
    },
    [process.env.DV_UITEST_BASE, prepared, LATE],
  );
  await surfacePage(page.context(), "2");
  await expect.poll(() => page.evaluate(() => !!window.__s.paneOn("main") && !!window.__s.paneOn("other"))).toBe(true);
  await page.evaluate(async () => {
    for (const screen of ["main", "other"]) await window.__s.put(window.__s.paneOn(screen), 0);
  });
}

// Nothing is wrong, within 12 s, and still after a moment. also(panes) -> what else is wrong, as a list.
async function right(page, steps, also = () => []) {
  const told = () => `after ${steps.length} steps:\n${steps.slice(-8).join("\n")}`;
  const look = async () => {
    const { wrong, panes } = await page.evaluate(() => window.__s.look());
    return [...wrong, ...also(panes)];
  };
  await expect.poll(look, { timeout: 12000, message: told() }).toEqual([]);
  await page.waitForTimeout(150);
  // A window that has just loaded may say more; the event of that comes within a tenth of a second.
  expect((await look()).filter((text) => text !== LATE), told()).toEqual([]);
  await expect.poll(look, { timeout: 12000, message: told() }).toEqual([]);
}

const ALL_VIEWS = ["stack", "2x2", "axial", "coronal", "sagittal", "3d"];
const SAID = { "2x2": "tiles", rotate: "oblique" };

// One step of the storage's, as a line of the trail.
async function change(page, { next, of }) {
  const kind = of(["withdraw", "withdraw", "arrive", "arrive", "arrive", "replace", "fail"]);
  const at = Math.floor(next() * 5);
  const level = 60 + Math.floor(next() * 150);
  await page.evaluate(([k, n, l]) => {
    const s = window.__s;
    const gone = s.stackOf.filter((sop) => s.has.get(sop).is !== "here");
    // What arrives is something that isn't here, if there is.
    return s.change(k, k === "arrive" && gone.length ? gone[n % gone.length] : s.stackOf[n], l);
  }, [kind, at, level]);
  return `${kind} ${at + 1} (${level})`;
}

for (const seed of SEEDS) {
  test(`views and images at random in a pane of each screen, seed ${seed}`, async ({ page }) => {
    test.setTimeout(180000);
    const pick = chooser(seed);
    await twoScreens(page, { prepared: seed % 2 === 0 });
    const steps = [];
    const last = { main: "stack", other: "stack" };
    for (let n = 0; n < STEPS; n += 1) {
      const screen = pick.of(["main", "other"]);
      const what = pick.next();
      if (what < 0.45) steps.push(await change(page, pick));
      else if (what < 0.55) {
        // The wheel, as a reader turns it: of a plane it is the depth.
        await page.evaluate(([w, by]) => {
          const area = window.__s.paneOn(w).$root.find(".viewport-area")[0];
          const box = area.getBoundingClientRect();
          area.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 * by, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, bubbles: true, cancelable: true }));
        }, [screen, pick.of([1, 1, -1])]);
        steps.push(`${screen}: scroll`);
      } else {
        const list = Array.from({ length: pick.of([1, 1, 2, 3, 4]) }, () => pick.of(ALL_VIEWS));
        const gap = pick.of([0, 0, 1, 2, 4, 8, 30]);
        await page.evaluate(
          async ([w, views, ms]) => {
            for (const [i, view] of views.entries()) {
              if (i && ms) await new Promise((resolve) => setTimeout(resolve, ms));
              window.__s.choose(window.__s.paneOn(w), view);
            }
          },
          [screen, list, gap],
        );
        last[screen] = list.at(-1);
        steps.push(`${screen}: ${list.join(", ")} (${gap} ms)`);
      }
      const failed = await page.evaluate(() => window.__s.stackOf.some((sop) => window.__s.has.get(sop).is === "failed"));
      await right(page, steps, (panes) =>
        ["main", "other"].flatMap((where, i) => {
          const want = SAID[last[where]] || last[where];
          const { view } = panes[i];
          // A volume that can't be made of an image that failed sends the pane back to the stack.
          if (view === want || (failed && view === "stack")) return [];
          return [`${where}: ${view}, though ${want} was chosen last`];
        }),
      );
      // Sent back to the stack, it stays there.
      if (failed) await page.evaluate(() => ["main", "other"].map((w) => window.__s.session.layout.get().screens[w === "main" ? 0 : 1].panes[0].view)).then(([a, b]) => Object.assign(last, a === "stack" ? { main: "stack" } : {}, b === "stack" ? { other: "stack" } : {}));
    }
  });

  test(`windows, layouts and series at random while images come and go, seed ${seed}`, async ({ page }) => {
    test.setTimeout(240000);
    const pick = chooser(1000 + seed);
    await twoScreens(page, { prepared: seed % 2 === 1 });
    const steps = [];
    const DO = {
      series: (s, n) => s.put(s.paneOn(n % 2 ? "main" : "other") || s.paneOn("main"), n % 3).then(() => {}),
      layout: (s, n) => window.DV.viewportGrid.setLayout(["1x1", "1x2", "2x2"][n % 3], { autoFill: false }),
      "layout.set": (s, n) => {
        const now = s.session.layout.get();
        const pane = (k) => ({ series: s.made.objects[[0, 5, 6][(n + k) % 3]].series, view: (n + k) % 3 === 0 ? ["stack", "coronal", "3d"][n % 4] || "stack" : "stack" });
        void s.session.layout.set({ ...now, screens: now.screens.map((screen, k) => ({ ...screen, rows: 1, cols: 2, panes: [pane(k), pane(k + 1)] })) });
      },
      maximize: (s, n) => void window.DV.viewportGrid.toggleMaximize(s.paneOn(n % 2 ? "main" : "other") || s.paneOn("main")),
      hide: () => {
        const doc = window.__station.windows["2"].document;
        const hidden = !doc.hidden;
        Object.defineProperty(doc, "hidden", { configurable: true, get: () => hidden });
        doc.dispatchEvent(new Event("visibilitychange"));
      },
      reload: () => window.__station.windows["2"].location.reload(),
      "close and open": async () => {
        window.__station.windows["2"].close();
        window.__station.set([]);
        await new Promise((resolve) => setTimeout(resolve, 600));
        window.__station.set(["2"]);
      },
      view: (s, n) => {
        const pane = s.paneOn(n % 2 ? "main" : "other") || s.paneOn("main");
        if (pane.selectedSeries && pane.selectedSeries.seriesInstanceUID === s.made.stack[0].series) s.choose(pane, ["stack", "2x2", "coronal", "3d"][n % 4]);
      },
    };
    for (let n = 0; n < STEPS; n += 1) {
      // Two at a time now and then: the change comes while the window goes.
      const kinds = [pick.of(Object.keys(DO)), ...(pick.next() < 0.5 ? [null] : [])];
      for (const kind of kinds) {
        if (!kind) {
          steps.push(await change(page, pick));
          continue;
        }
        const arg = Math.floor(pick.next() * 12);
        await page.evaluate(`(${DO[kind]})(window.__s, ${arg})`);
        steps.push(`${kind} ${arg}`);
      }
      await right(page, steps);
    }
  });
}
