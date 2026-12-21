const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage, shownIn } = require("./station");

// A viewer on four screens whose study changes just as screen 2 closes and screen 3 reloads (docs/viewer-host-contract.md
// sections 3 and 7): the panes of both are still the viewer's, without a window, and the last screen is told all the same.

// What the last screen shows, put there by `show`, and the level it has there before and after the first image is another.
const VIEWS = {
  "a plane": { show: "(pane) => pane.setMprView('axial')" },
  "a stack": { show: "() => {}" },
  tiles: { show: "(pane) => pane.setTileGrid('2x2')", at: [0.25, 0.25] },
};

// When the change comes: in the same task, or once neither document has a window any more.
const MOMENTS = { "in the task that closes and reloads them": false, "once their documents are gone": true };

async function fourScreens(page, { show, at = [0.5, 0.5] }) {
  await storagePage(page);
  await addStation(page, { screens: ["2", "3", "4"] });
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open({ station: window.__station.host });
  });
  const pages = {};
  for (const id of ["2", "3", "4"]) {
    pages[id] = await surfacePage(page.context(), id);
    await expect.poll(() => shownIn(pages[id])).toMatchObject({ patient: "A", covered: false });
  }
  await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(40);
  await page.evaluate(async ([how, [x, y]]) => {
    const s = window.__s;
    const grid = window.DV.viewportGrid;
    const windows = window.__station.windows;
    // The panes are in the order in which the windows were there, whichever of them that was.
    const last = () => grid.controllers.find((pane) => pane.doc === windows["4"].document);
    // Made before the first await: the page's policy lets code given as text run only in the task that evaluate() began
    // (the panes' series may take more than one).
    const showOn = new Function(`return (${how})`)();
    for (const n of grid.controllers.keys()) await grid.activateSeriesInPane(n, s.made.studyUid, grid.controllers[0].seriesIndex);
    const answer = await showOn(last());
    // The grey level at that place of the last screen's picture, or null where there is none.
    s.last = () => {
      const { body, defaultView } = windows["4"].document;
      const shown = [...body.querySelectorAll(".viewer-gpu-canvas, .viewer-image, .viewer-tile-canvas")].find((el) => {
        const style = defaultView.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length && (el.naturalWidth || el.width);
      });
      if (!shown) return null;
      const one = document.createElement("canvas");
      one.width = one.height = 1;
      const ctx = one.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(shown, Math.floor((shown.naturalWidth || shown.width) * x), Math.floor((shown.naturalHeight || shown.height) * y), 1, 1, 0, 0, 1, 1);
      const [level, , , alpha] = ctx.getImageData(0, 0, 1, 1).data;
      return alpha && level ? level : null;
    };
    // That level and, of tiles, what they wait for: what a test says when there is no picture. `frames`: the animation frames
    // that the last screen's window has run since it was asked to show them.
    let frames = 0;
    const count = () => {
      frames += 1;
      windows["4"].requestAnimationFrame(count);
    };
    windows["4"].requestAnimationFrame(count);
    s.lastState = () => {
      const { tileMode: tiles, $root } = last();
      const state = { level: s.last(), answer, frames, visibility: windows["4"].document.visibilityState, pane: $root[0].className };
      if (!tiles) return state;
      const { area, canvas, _layer: layer } = tiles;
      return {
        ...state, grid: tiles.grid, isDrawn: tiles.isDrawn, frameAsked: tiles._raf, uploading: tiles._uploading,
        inflight: [...tiles._inflight.keys()], errors: [...tiles._errors], held: [...tiles._ownKeys], area: [area.clientWidth, area.clientHeight],
        canvas: [canvas.width, canvas.height, canvas.className], window: tiles.window, textures: layer && [...layer._textures.keys()],
        isLost: !layer || layer.disposed || !!(layer._shared && layer._shared.lost),
      };
    };
    s.lastText = () => windows["4"].document.body.innerText;
    // The viewer looks at its windows four times a second: not until s.held is false.
    const { prototype } = window.DV.SurfaceManager;
    const check = prototype._check;
    prototype._check = function () {
      if (!s.held) check.call(this);
    };
    s.leave = async (wait) => {
      s.held = true;
      const documents = ["2", "3"].map((id) => windows[id].document);
      windows["2"].close();
      windows["3"].location.reload();
      for (const end = Date.now() + 5000; wait && documents.some((d) => d.defaultView) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 1));
      return documents.filter((d) => !d.defaultView).length;
    };
    // What `look` finds in the event `what` itself, once it reached every part of the viewer.
    s.inTheEvent = (what, look) =>
      new Promise((resolve) => {
        window.DV.studyViews.register({
          name: "this test",
          shows: ["nothing"],
          [what]: (change) => (what === "replaced" || change.metadata) && resolve({ found: look(), panes: grid.controllers.length }),
        });
      });
  }, [show, at]);
  return pages;
}

const level = (page) => page.evaluate(() => window.__s.last());
const state = (page) => page.evaluate(() => window.__s.lastState());

for (const [view, how] of Object.entries(VIEWS)) {
  for (const [moment, wait] of Object.entries(MOMENTS)) {
    test.describe(`${view} on the last screen, ${moment}`, () => {
      let pages;
      let before;

      test.beforeEach(async ({ page }) => {
        pages = await fourScreens(page, how);
        await expect.poll(() => state(page)).toMatchObject({ level: expect.any(Number) });
        before = await level(page);
      });

      test("an image is withdrawn, and comes back", async ({ page }) => {
        const got = await page.evaluate(async (w) => {
          const s = window.__s;
          const gone = await s.leave(w);
          const seen = s.inTheEvent("replaced", s.last);
          s.study.withdraw(s.made.stack[0].sop);
          return { gone, ...(await seen) };
        }, wait);
        expect(got).toEqual({ gone: wait ? 2 : 0, found: null, panes: 4 });
        await page.evaluate(() => {
          window.__s.held = false;
          return window.__s.arrive(window.__s.made.stack[0].sop);
        });
        await expect.poll(() => level(page)).toBe(before);
        await expect.poll(() => shownIn(pages["3"])).toMatchObject({ covered: false, image: true });
      });

      test("an image is replaced", async ({ page }) => {
        const got = await page.evaluate(async (w) => {
          const s = window.__s;
          const gone = await s.leave(w);
          const seen = s.inTheEvent("replaced", s.last);
          const { study, series } = s.made.stack[0];
          s.others = s.made.stack.map(({ sop }, i) => s.synthetic.syntheticImage({ study, series, sop, number: i + 1, levels: [180] }));
          s.study.replace(s.others[0]);
          return { gone, ...(await seen) };
        }, wait);
        expect(got).toEqual({ gone: wait ? 2 : 0, found: null, panes: 4 });
        await page.evaluate(async () => {
          const s = window.__s;
          s.held = false;
          for (const other of s.others.slice(1)) s.study.replace(other);
          await s.arrive(s.others.map((o) => o.sop));
        });
        await expect.poll(async () => Math.abs((await level(page)) - 180) <= 2).toBe(true);
        await expect.poll(() => shownIn(pages["3"])).toMatchObject({ covered: false, image: true });
      });

      test("the patient is corrected", async ({ page }) => {
        expect(await page.evaluate(() => window.__s.lastText())).toContain("SYN-90");
        const got = await page.evaluate(async (w) => {
          const s = window.__s;
          const gone = await s.leave(w);
          const seen = s.inTheEvent("reread", s.lastText);
          const deliver = s.study.deliver;
          s.study.deliver = () => {};
          for (const o of s.made.objects) {
            s.study.header(o.sop, { ...o.header, "00100010": { vr: "PN", Value: [{ Alphabetic: "OTHER^BETA" }] }, "00100020": { vr: "LO", Value: ["NEW-11"] } });
          }
          s.study.deliver = deliver;
          s.study.describe({ patientName: "OTHER^BETA", patientId: "NEW-11" });
          return { gone, ...(await seen) };
        }, wait);
        expect(got).toMatchObject({ gone: wait ? 2 : 0, panes: 4 });
        // The copy of the toolbar follows the toolbar; the two screens are still not missed.
        await expect.poll(() => page.evaluate(() => window.__s.lastText())).toContain("NEW-11");
        expect(await page.evaluate(() => window.__s.lastText())).not.toMatch(/SYN-90|ALPHA/);
        expect(await page.evaluate(() => window.DV.viewportGrid.controllers.length)).toBe(4);
        await page.evaluate(() => (window.__s.held = false));
        await expect.poll(() => level(page)).toBe(before);
        await expect(pages["3"].locator("body")).toContainText("NEW-11");
      });

      test("the study is taken back", async ({ page }) => {
        const got = await page.evaluate(async (w) => {
          const s = window.__s;
          const gone = await s.leave(w);
          s.study.revoke("access");
          const found = [s.last(), /SYN-90|ALPHA|SYNTHETIC/.test(s.lastText())];
          for (const end = Date.now() + 5000; !s.closed && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
          return { gone, found, closed: s.closed, left: document.getElementById("viewer").innerHTML };
        }, wait);
        expect(got).toEqual({ gone: wait ? 2 : 0, found: [null, false], closed: { reason: "access" }, left: "" });
        for (const id of ["3", "4"]) await expect.poll(() => shownIn(pages[id])).toMatchObject({ patient: "", image: false, covered: true });
      });
    });
  }
}
