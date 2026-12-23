const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");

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
      return { view, state, level: s.level(0) !== null, picture: pane().$root.is("[data-picture]:not(.mpr-awaiting-plane)") };
    };
  });
  await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(40);
  // The volume that is made in the background is here.
  await expect.poll(() => page.evaluate(() => !!window.DV.viewportGrid.controllers[0].mprController._residentVolumeSeriesUid)).toBe(true);
}
const seen = (page) => page.evaluate(() => window.__s.seen());
const SHOWN = { state: "ready", level: true, picture: true };
const AWAITED = { state: "waiting", level: false, picture: false };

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

// ---- a view and a change of the series close together (found by random-views.spec.js) ----

const incomplete = (page) => expect.poll(() => page.evaluate(() => window.__s.missing(0))).toContain("4 of 5");

test("a plane chosen right after an image was withdrawn, while the stack showed another, and chosen again: never one of the old volume", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const s = window.__s;
    const { study, made } = s;
    const gone = new Promise((resolve) => {
      window.DV.studyViews.register({ name: "this test", shows: ["nothing"], replaced: () => setTimeout(resolve) });
    });
    study.withdraw(made.stack[3].sop);
    return gone.then(() => s.choose("sagittal"));
  });
  for (const choice of ["sagittal", "stack", "coronal"]) {
    if (choice !== "sagittal") await page.evaluate((name) => window.__s.choose(name), choice);
    await page.waitForTimeout(700);
    expect(await seen(page)).toEqual({ view: choice, ...(choice === "stack" ? SHOWN : AWAITED) });
  }
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[3].sop));
  await expect.poll(() => seen(page)).toEqual({ view: "coronal", ...SHOWN });
});

test("a plane that has just been chosen isn't ready before it is drawn", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[3].sop));
  await incomplete(page);
  const at = await page.evaluate(() => {
    window.__s.choose("coronal");
    return window.__s.seen().state;
  });
  expect(at).toBe("waiting");
});

test("a plane goes with an image of its volume, and the pane is back on the stack: at the image it had, and tiles stay", async ({ page }) => {
  await open(page);
  const index = () => page.evaluate(() => window.DV.viewportGrid.controllers[0].selectedSeriesImageIndex);
  await page.evaluate(() => {
    window.__s.scroll();
    window.__s.scroll();
  });
  await expect.poll(index).toBe(2);
  for (const view of ["stack", "2x2"]) {
    await page.evaluate(() => window.__s.choose("coronal"));
    await expect.poll(() => seen(page)).toEqual({ view: "coronal", ...SHOWN });
    await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[4].sop));
    await expect.poll(() => seen(page)).toEqual({ view: "coronal", ...AWAITED });
    await page.evaluate((name) => ["stack", name].forEach(window.__s.choose), view);
    await page.evaluate(() => window.__s.arrive(window.__s.made.stack[4].sop));
    await page.waitForTimeout(700);
    expect(await seen(page)).toMatchObject({ view: view === "2x2" ? "tiles" : "stack", state: "ready" });
    if (view === "stack") expect(await index()).toBe(2);
  }
});

for (const view of ["coronal", "3d"]) {
  test(`${view} waits for an image, and another one is replaced before that comes: it is there once both are`, async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[3].sop));
    await incomplete(page);
    await page.evaluate((name) => window.__s.choose(name), view);
    await expect.poll(() => seen(page)).toEqual({ view, ...AWAITED });
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const s = window.__s;
      const { study, series, sop } = s.made.stack[1];
      s.study.replace(s.synthetic.syntheticImage({ study, series, sop, number: 2, levels: [90] }));
      return s.arrive([sop, s.made.stack[3].sop]);
    });
    await expect.poll(() => seen(page)).toEqual({ view, ...SHOWN });
  });
}

test("an image that failed for good is fetched again after all: the pane says that it is to come", async ({ page }) => {
  await open(page);
  const note = () => page.evaluate(() => window.__s.note(0));
  await page.evaluate(() => window.__s.study.fail(window.__s.made.stack[0].sop, { message: "the archive refused it" }));
  await expect.poll(note).toBe("Image 1 of 5 could not be loaded: the archive refused it");
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[0].sop)); // no bytes of it, and no error
  await expect.poll(note).toBe("Image 1 of 5 has not arrived yet");
  expect(await seen(page)).toMatchObject({ view: "stack", ...AWAITED });
});

// A pane that fails to follow a replacement doesn't keep the old picture as if it were current.
for (const view of ["coronal", "stack"]) {
  test(`a ${view} pane that throws when its image is replaced shows nothing of the old one, and the new one once it is here`, async ({ page, consoleErrors }) => {
    consoleErrors.allow(/a fault of this test|objects were replaced/);
    await open(page);
    await page.evaluate((v) => window.__s.choose(v), view);
    await expect.poll(() => seen(page)).toEqual({ view, ...SHOWN });
    const sop = await page.evaluate((v) => {
      const s = window.__s;
      const pane = window.DV.viewportGrid.controllers[0];
      pane.contentReplaced = () => {
        delete pane.contentReplaced;
        throw new Error("a fault of this test");
      };
      const object = v === "stack" ? s.made.stack[0] : s.made.stack[2];
      s.study.replace(s.synthetic.syntheticImage({ study: object.study, series: object.series, sop: object.sop, number: object.number || 1, levels: [220] }));
      return object.sop;
    }, view);
    await page.waitForTimeout(500);
    const meanwhile = await seen(page);
    expect(meanwhile.state === "ready" && meanwhile.level, JSON.stringify(meanwhile)).toBe(false);
    await page.evaluate((one) => window.__s.arrive(one), sop);
    await expect.poll(() => seen(page)).toEqual({ view, ...SHOWN });
    if (view === "stack") await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(220);
  });
}

// What is read under the pointer, in an ROI or by an extension comes from the picture that the pane shows, or from nothing.
async function probe(page) {
  return page.evaluate(() => {
    const pane = window.DV.viewportGrid.controllers[0];
    const box = pane.$root[0].getBoundingClientRect();
    const text = window.DV.pxpProbeAtScreenPoint(pane, box.left + box.width / 2, box.top + box.height / 2, "CT", null);
    return { source: !!pane._resolveGpuProbeSource(), value: text || null };
  });
}
for (const when of ["while the plane is shown", "before the plane is chosen"]) {
  test(`an image of a plane's volume is withdrawn ${when}: nothing is read from the old volume until the plane is drawn again`, async ({ page }) => {
    await open(page);
    if (when === "while the plane is shown") {
      await page.evaluate(() => window.__s.choose("coronal"));
      await expect.poll(() => seen(page)).toEqual({ view: "coronal", ...SHOWN });
      expect((await probe(page)).source).toBe(true);
    }
    await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[2].sop));
    await expect.poll(() => page.evaluate(() => window.__s.missing(0))).toContain("4 of 5");
    if (when !== "while the plane is shown") await page.evaluate(() => window.__s.choose("coronal"));
    await expect.poll(() => seen(page)).toEqual({ view: "coronal", ...AWAITED });
    expect(await probe(page)).toEqual({ source: false, value: null });
    await page.evaluate(() => window.__s.arrive(window.__s.made.stack[2].sop));
    await expect.poll(() => seen(page)).toEqual({ view: "coronal", ...SHOWN });
    expect((await probe(page)).source).toBe(true);
  });
}

test("layout.set() with a stack over a pane with tiles: the stack", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.__s.choose("2x2"));
  await expect.poll(() => seen(page)).toMatchObject({ view: "tiles" });
  const state = await page.evaluate(async () => {
    const { layout } = window.__s.session;
    const now = layout.get();
    return layout.set({ ...now, screens: now.screens.map((screen) => ({ ...screen, panes: screen.panes.map((pane) => ({ ...pane, view: "stack" })) })) });
  });
  expect(state.screens[0].panes[0].view).toBe("stack");
  await expect.poll(() => seen(page)).toEqual({ view: "stack", ...SHOWN });
});

// A host may lay the panes out at once, before the storage has listed a series: what it set is what is shown when they come.
// `later`: the listing is complete in one turn and the bytes (with them the headers) come in a later one.
for (const [layout, later] of [["two series", false], ["nothing", false], ["two series", true]]) {
  test(`a layout of ${layout} set before any series is here is kept when the series come${later ? ", listed before their bytes" : ""}, and no protocol hangs the study`, async ({ page }) => {
    await storagePage(page, { list: false });
    const set = await page.evaluate(async ({ what, later }) => {
      const s = window.__s;
      s.study.list([], { listing: "partial", summary: s.summary });
      await s.open();
      const { layout: l } = s.session;
      const now = l.get();
      const [stack, single] = [s.made.stack[2], s.made.single];
      const panes = what === "nothing" ? [null, null] : [{ study: s.made.studyUid, series: single.series, view: "stack" }, { study: s.made.studyUid, series: stack.series, sop: stack.sop, view: "stack" }];
      await l.set({ ...now, screens: [{ screenId: now.screens[0].screenId, rows: 1, cols: 2, panes }] });
      s.study.list(s.made.objects, { listing: "complete", summary: s.summary, header: !later });
      if (later) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const reserved = DV.viewportGrid.controllers.slice(0, 2).map((c) => c.$root.find(".viewer-not-here").text());
        if (reserved.some((text) => /not in the study/.test(text))) throw new Error(`given up before the headers came: ${reserved}`);
      }
      await s.arrive(s.made.objects.map((o) => o.sop));
      return panes.map((p) => p && [p.series, p.sop]);
    }, { what: layout, later });
    const shown = () => page.evaluate(() => {
      const state = window.__s.session.layout.get();
      return { protocol: state.protocol || null, panes: state.screens[0].panes.map((p) => (p.series ? [p.series, p.sop] : null)) };
    });
    const want = { protocol: null, panes: set.map((p) => p && [p[0], p[1] || expect.any(String)]) };
    await expect.poll(shown, { timeout: 8000 }).toEqual(want);
    await page.waitForTimeout(800);
    expect(await shown()).toEqual(want);
  });
}

// The headers come one by one, so the series is there before the image of it that the host asked for.
for (const moved of [false, true]) {
  test(`a layout names an image whose header comes after the others': ${moved ? "a reader who scrolled meanwhile stays where they are" : "it is shown when it is here"}`, async ({ page }) => {
    await storagePage(page, { list: false });
    const { asked, others } = await page.evaluate(async () => {
      const s = window.__s;
      s.study.list([], { listing: "partial", summary: s.summary });
      await s.open();
      const { layout } = s.session;
      const now = layout.get();
      const image = s.made.stack[2];
      const panes = [{ study: s.made.studyUid, series: image.series, sop: image.sop, view: "stack" }];
      await layout.set({ ...now, screens: [{ screenId: now.screens[0].screenId, rows: 1, cols: 1, panes }] });
      s.study.list(s.made.objects, { listing: "complete", summary: s.summary, header: false });
      const sops = s.made.stack.map((o) => o.sop).filter((sop) => sop !== image.sop);
      await s.arrive(sops.slice(1));
      return { asked: image.sop, others: sops };
    });
    const shown = () => page.evaluate(() => window.__s.session.layout.get().screens[0].panes[0].sop);
    const count = () => page.evaluate(() => (window.DV.viewportGrid.controllers[0].selectedSeries?.instances || []).length);
    await expect.poll(count).toBe(3);
    const first = await shown();
    expect(others).toContain(first);
    // Another that comes before it, in the series too.
    await page.evaluate((sop) => window.__s.arrive(sop), others[0]);
    await expect.poll(count).toBe(4);
    if (moved) {
      const isLast = await page.evaluate(() => window.DV.viewportGrid.controllers[0].selectedSeriesImageIndex === 3);
      await page.evaluate((step) => window.DV.viewportGrid.controllers[0].navigateSeriesImages(step), isLast ? -1 : 1);
      await expect.poll(shown).not.toBe(first);
    }
    const before = await shown();
    await page.evaluate((sop) => window.__s.arrive(sop), asked);
    await expect.poll(count).toBe(5);
    const want = moved ? before : asked;
    await expect.poll(shown).toBe(want);
    await page.waitForTimeout(500);
    expect(await shown()).toBe(want);
  });
}

// Two calls of set() for one pane: what the last one asked for is what it shows, whichever is done first.
test.describe("the layout is set twice in a row", () => {
  // Every image is here, and the pane shows another series. s.hold(what, n) holds the answer to the n-th time from now that
  // the study ("study") or the first image of the series ("picture", every time) is asked for, until s.give(error).
  async function twice(page) {
    await storagePage(page);
    await page.evaluate(async () => {
      const s = window.__s;
      const { stack, single, studyUid: study } = s.made;
      await s.arrive(s.made.objects.map((o) => o.sop));
      await s.open();
      const { layout } = s.session;
      const pane = () => window.DV.viewportGrid.controllers[0];
      const { screenId } = layout.get().screens[0];
      s.wants = {
        second: { study, series: stack[1].series, sop: stack[1].sop, view: "stack" },
        fourth: { study, series: stack[3].series, sop: stack[3].sop, view: "stack" },
        first: { study, series: stack[0].series, sop: stack[0].sop, view: "stack" },
        axial: { study, series: stack[0].series, view: "axial" },
        single: { study, series: single.series, sop: single.sop, view: "stack" },
        another: { study: "1.2.826.0.1.3680043.10.1512.99", series: "1.2.826.0.1.3680043.10.1512.99.1", view: "stack" },
        nothing: null,
      };
      s.set = (name) => layout.set({ screens: [{ screenId, rows: 1, cols: 1, panes: [s.wants[name]] }] });
      s.asked = 0;
      s.hold = (what, nth = 1) => {
        s.asked = 0;
        const given = new Promise((resolve, reject) => (s.give = (error) => (error ? reject(new Error(error)) : resolve())));
        given.catch(() => {});
        const { studyStore, source } = pane();
        const [on, name] = what === "study" ? [studyStore, "getOrLoadStudy"] : [source, "wsRequest"];
        const real = on[name];
        on[name] = function (...args) {
          const isIt = what === "study" || (/^studies\.(render|image)/.test(args[0]) && JSON.stringify(args[1]).includes(`"${stack[0].sop}"`));
          if (!isIt) return real.apply(this, args);
          s.asked += 1;
          if (what === "study" && s.asked !== nth) return real.apply(this, args);
          return Object.assign(given.then(() => real.apply(this, args)), { requestId: `held-${s.asked}` });
        };
      };
      s.shown = () => {
        const { series, sop, view, state } = layout.get().screens[0].panes[0];
        return { series, sop, view, state };
      };
      await s.set("single");
    });
    await expect.poll(() => shown(page)).toMatchObject({ state: "ready" });
  }
  const shown = (page) => page.evaluate(() => window.__s.shown());
  const want = (page, name) => page.evaluate((key) => {
    const { series, sop, view } = window.__s.wants[key] || { view: "stack" };
    return { series, ...(sop ? { sop } : {}), view, state: series ? "ready" : "empty" };
  }, name);
  const stays = async (page, name) => {
    const wanted = await want(page, name);
    await expect.poll(() => shown(page)).toMatchObject(wanted);
    await page.waitForTimeout(500);
    expect(await shown(page)).toMatchObject(wanted);
  };

  const PAIRS = [["second", "fourth"], ["second", "axial"], ["axial", "second"], ["second", "nothing"]];
  for (const [older, newer] of PAIRS) {
    for (const nth of [1, 2]) {
      if (nth === 2 && newer === "nothing") continue; // it asks for no study
      test(`${older}, then ${newer}, and the study is there later for the ${nth === 1 ? "older" : "newer"} one: ${newer}`, async ({ page }) => {
        await twice(page);
        await page.evaluate(async ([a, b, n]) => {
          const s = window.__s;
          s.hold("study", n);
          const sets = [s.set(a), s.set(b)];
          await sets[2 - n];
          await new Promise((resolve) => setTimeout(resolve, 300));
          s.give();
          await Promise.all(sets);
        }, [older, newer, nth]);
        await stays(page, newer);
      });
    }
  }

  test("the older one's study can't be read, and that is known later: the pane shows what the newer one asked for", async ({ page }) => {
    await twice(page);
    await page.evaluate(async () => {
      const s = window.__s;
      s.hold("study");
      const sets = [s.set("another"), s.set("fourth")];
      await sets[1];
      await new Promise((resolve) => setTimeout(resolve, 300));
      s.give("not now");
      await Promise.all(sets);
    });
    await stays(page, "fourth");
  });

  // The older one has given the pane its series, and waits for the picture that the series begins with.
  for (const [older, newer] of [["second", "fourth"], ["second", "axial"], ["axial", "fourth"], ["second", "first"]]) {
    test(`${older}, then ${newer} before the first picture of the series is drawn: ${newer}`, async ({ page }) => {
      await twice(page);
      await page.evaluate((name) => {
        window.__s.hold("picture");
        return window.__s.set(name);
      }, older);
      await expect.poll(() => page.evaluate(() => window.__s.asked)).toBeGreaterThan(0);
      await page.evaluate(async (name) => {
        await window.__s.set(name);
        await new Promise((resolve) => setTimeout(resolve, 300));
        window.__s.give();
      }, newer);
      await stays(page, newer);
    });
  }

  // What fills the pane after set() was called, while that still loads: a protocol, by its id or from the menu, or the reader.
  const AFTER = {
    "a protocol": () => window.__s.session.layout.applyProtocol("builtin:default"),
    "a protocol from the menu": () => {
      const { DV } = window;
      DV.root.querySelector('#protocol-select-menu [data-protocol-id="builtin:default"]').click();
    },
    "the reader with another series": () => {
      const { viewportGrid } = window.DV;
      const { study, series } = window.__s.wants.single;
      const index = viewportGrid.studyStore.getEntry(study).seriesList.findIndex((x) => x.seriesInstanceUID === series);
      void viewportGrid.activateSeriesInPane(0, study, index);
    },
    "the reader with the same series": () => {
      const { viewportGrid } = window.DV;
      const { study, series } = window.__s.wants.first;
      const index = viewportGrid.studyStore.getEntry(study).seriesList.findIndex((x) => x.seriesInstanceUID === series);
      void viewportGrid.activateSeriesInPane(0, study, index);
    },
  };
  const protocolOf = (page) => page.evaluate(() => (window.__s.session.layout.get().protocol || {}).id || null);
  for (const [what, fill] of Object.entries(AFTER)) {
    const name = what === "the reader with another series" ? "single" : "first";
    const protocol = what.startsWith("a protocol") ? "builtin:default" : null;
    for (const asked of ["second", "axial", "another"]) {
      test(`${asked}, then ${what} fills the pane before the study is there${asked === "another" ? ", which can't be read" : ""}: ${name}`, async ({ page }) => {
        await twice(page);
        await page.evaluate((key) => {
          window.__s.hold("study");
          window.__s.first = window.__s.set(key);
        }, asked);
        await expect.poll(() => page.evaluate(() => window.__s.asked)).toBe(1);
        await page.evaluate(fill);
        await stays(page, name);
        await page.evaluate(async (why) => {
          window.__s.give(why);
          await window.__s.first;
        }, asked === "another" ? "not now" : undefined);
        await stays(page, name);
        expect(await protocolOf(page)).toBe(protocol);
      });
    }

    for (const asked of ["second", "axial"]) {
      test(`${asked}, then ${what} fills the pane before the first picture is drawn: ${name}`, async ({ page }) => {
        await twice(page);
        await page.evaluate((key) => {
          window.__s.hold("picture");
          return window.__s.set(key);
        }, asked);
        await expect.poll(() => page.evaluate(() => window.__s.asked)).toBeGreaterThan(0);
        await page.evaluate(fill);
        await page.evaluate(() => window.__s.give());
        await stays(page, name);
        expect(await protocolOf(page)).toBe(protocol);
      });
    }

    test(`second, then ${what} fills the pane while it is on its way to its image: ${name}`, async ({ page }) => {
      await twice(page);
      await page.evaluate(() => window.__s.set("fourth"));
      await stays(page, "fourth");
      await page.evaluate(() => {
        const s = window.__s;
        const pane = window.DV.viewportGrid.controllers[0];
        const { _selectSeriesIndex: select } = pane;
        const given = new Promise((resolve) => (s.give = resolve));
        pane._selectSeriesIndex = function (...args) {
          delete pane._selectSeriesIndex;
          return Promise.all([select.apply(this, args), given]);
        };
        return s.set("second");
      });
      await page.evaluate(fill);
      await page.evaluate(() => window.__s.give());
      await stays(page, name);
    });
  }

  // What was asked for is here, and only the picture that the series begins with is late.
  for (const asked of ["second", "axial"]) {
    for (const what of ["turns the wheel", "chooses a tool"]) {
      test(`${asked}, and the reader ${what} before the first picture of the series is drawn: the pane stays`, async ({ page }) => {
        await twice(page);
        await page.evaluate((key) => {
          window.__s.hold("picture");
          return window.__s.set(key);
        }, asked);
        await expect.poll(() => page.evaluate(() => window.__s.asked)).toBeGreaterThan(0);
        const { sop: first } = await shown(page);
        const box = await page.locator(".viewport-area").first().boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        if (what === "turns the wheel") {
          // Two images on, where nobody sent the pane.
          for (const n of [1, 2]) {
            await page.mouse.wheel(0, 120);
            await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].selectedSeriesImageIndex)).toBe(n);
          }
        } else await page.locator("#btn-tool-window").click();
        const before = await shown(page);
        if (what === "turns the wheel") expect(before.sop).not.toBe(first);
        const tool = await page.evaluate(() => window.DV.viewportGrid.controllers[0].viewerToolMode);
        await page.evaluate(() => window.__s.give());
        await expect.poll(() => shown(page)).toEqual({ ...before, state: "ready" });
        await page.waitForTimeout(500);
        expect(await shown(page)).toEqual({ ...before, state: "ready" });
        expect(await page.evaluate(() => window.DV.viewportGrid.controllers[0].viewerToolMode)).toBe(tool);
      });
    }
  }

  test("second, and the reader turns the wheel while the pane is on its way to it: the pane stays", async ({ page }) => {
    await twice(page);
    await page.evaluate(() => window.__s.set("fourth"));
    await stays(page, "fourth");
    await page.evaluate(() => {
      const s = window.__s;
      const pane = window.DV.viewportGrid.controllers[0];
      const { _selectSeriesIndex: select } = pane;
      const given = new Promise((resolve) => (s.give = resolve));
      pane._selectSeriesIndex = function (...args) {
        delete pane._selectSeriesIndex;
        return Promise.all([select.apply(this, args), given]);
      };
      return s.set("second");
    });
    const box = await page.locator(".viewport-area").first().boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (const n of [1, 2]) {
      await page.mouse.wheel(0, 120);
      await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].selectedSeriesImageIndex)).toBe(n);
    }
    const { sop } = await shown(page);
    await page.evaluate(() => window.__s.give());
    await page.waitForTimeout(500);
    expect((await shown(page)).sop).toBe(sop);
  });

  // The older one is on its way from one image of the series to another, by the first.
  for (const newer of ["first", "axial"]) {
    test(`second, then ${newer} while the older one is on its way to its image: ${newer}`, async ({ page }) => {
      await twice(page);
      await page.evaluate(() => window.__s.set("fourth"));
      await expect.poll(() => shown(page)).toMatchObject(await want(page, "fourth"));
      await page.evaluate(async (name) => {
        const s = window.__s;
        const pane = window.DV.viewportGrid.controllers[0];
        const { _selectSeriesIndex: select } = pane;
        const given = new Promise((resolve) => (s.give = resolve));
        pane._selectSeriesIndex = function (...args) {
          delete pane._selectSeriesIndex;
          return Promise.all([select.apply(this, args), given]);
        };
        await s.set("second");
        await new Promise((resolve) => setTimeout(resolve, 300));
        await s.set(name);
        s.give();
      }, newer);
      await stays(page, newer);
    });
  }
});

// The pane shows another image of the series while it waits for the one that the layout names. Once the reader has begun with
// that image, it stays, with all they did to it. Pane 1 waits in the same way, or shows another series that is there.
test.describe("a layout names an image that isn't here yet", () => {
  async function waiting(page, { both = false } = {}) {
    await storagePage(page, { list: false });
    return page.evaluate(async (two) => {
      const s = window.__s;
      // What listens for the reader while a pane waits, at a document or at the viewer's element in it.
      s.heard = [];
      const { addEventListener: add, removeEventListener: remove } = EventTarget.prototype;
      const is = (type, options) => ["pointerdown", "wheel", "keydown"].includes(type) && !!(options && (options === true || options.capture));
      EventTarget.prototype.addEventListener = function (type, fn, options) {
        if (is(type, options)) s.heard.push({ at: this, type, fn });
        return add.call(this, type, fn, options);
      };
      EventTarget.prototype.removeEventListener = function (type, fn, options) {
        if (is(type, options)) s.heard = s.heard.filter((h) => h.at !== this || h.type !== type || h.fn !== fn);
        return remove.call(this, type, fn, options);
      };
      s.study.list([], { listing: "partial", summary: s.summary });
      await s.open();
      s.before = s.heard.filter(({ at }) => at === document || at === window.DV.root).length;
      const { layout } = s.session;
      const [asked, other] = [s.made.stack[2], s.made.single];
      const pane = { study: s.made.studyUid, series: asked.series, sop: asked.sop, view: "stack" };
      s.setAgain = () => layout.set({ screens: [{ screenId: layout.get().screens[0].screenId, rows: 1, cols: 2, panes: [pane, two ? pane : { ...pane, series: other.series, sop: other.sop }] }], active: { screenId: layout.get().screens[0].screenId, pane: 0 } });
      await s.setAgain();
      s.study.list(s.made.objects, { listing: "complete", summary: s.summary, header: false });
      await s.arrive([...s.made.stack.map((o) => o.sop).filter((sop) => sop !== asked.sop), other.sop]);
      s.now = (n = 0) => {
        const c = window.DV.viewportGrid.controllers[n];
        const { sop, view } = s.session.layout.get().screens[0].panes[n];
        const { zoom, invert } = c.viewerImageState;
        return { sop, view, zoom, invert, tool: c.viewerToolMode, window: [c.currentWindowCenter, c.currentWindowWidth] };
      };
      return asked.sop;
    }, both);
  }
  const now = (page, n) => page.evaluate((i) => window.__s.now(i), n);
  const count = (page) => page.evaluate(() => (window.DV.viewportGrid.controllers[0].selectedSeries?.instances || []).length);
  const here = (page) => expect.poll(async () => [await count(page), await page.evaluate(() => [0, 1].every((n) => window.__s.level(n) !== null))]).toEqual([4, true]);
  const comes = async (page, asked) => {
    await page.evaluate((sop) => window.__s.arrive(sop), asked);
    await expect.poll(() => count(page)).toBe(5);
    await page.waitForTimeout(500);
  };
  const centre = async (page, n) => {
    const box = await page.locator(".viewport-area").nth(n).boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  const listeners = (page) => page.evaluate(() => window.__s.heard.filter(({ at }) => at === document || at === window.DV.root).length - window.__s.before);

  const WORK = {
    "a window, a zoom and an inversion": async (page) => {
      await page.mouse.click(...(await centre(page, 0)));
      await page.evaluate(() => {
        const c = window.DV.viewportGrid.controllers[0];
        c.setViewerToolMode("window");
        c.updateWindowLevel(77, 99);
        Object.assign(c.viewerImageState, { zoom: 2.5, invert: true });
        c.applyViewerImageState();
      });
    },
    "a tool from the toolbar": (page) => page.locator("#btn-tool-window").click(),
    "a tool by its key": (page) => page.keyboard.press("w"),
    "a pan drag, the button down": async (page) => {
      await page.evaluate(() => window.DV.viewportGrid.controllers[0].setViewerToolMode("pan"));
      const [x, y] = await centre(page, 0);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 30, y + 10, { steps: 3 });
    },
    "a turn of the wheel there and back": async (page) => {
      const first = (await now(page)).sop;
      await page.mouse.move(...(await centre(page, 0)));
      const isLast = await page.evaluate(() => window.DV.viewportGrid.controllers[0].selectedSeriesImageIndex === 3);
      await page.mouse.wheel(0, isLast ? -120 : 120);
      await expect.poll(async () => (await now(page)).sop).not.toBe(first);
      await page.mouse.wheel(0, isLast ? 120 : -120);
      await expect.poll(async () => (await now(page)).sop).toBe(first);
    },
    "tiles from the pane's menu": async (page) => {
      await page.locator(".viewport-pane").first().locator("[data-hud-menu=navigation]").click();
      await page.getByRole("menuitem", { name: "Tiles" }).hover();
      await page.getByRole("menuitemcheckbox", { name: "1×2" }).click();
      // The pane is drawn anew, and has no window from some time after the click until its picture is there.
      await expect(async () => {
        const drawn = await now(page);
        expect(drawn).toMatchObject({ view: "tiles", window: [128, 256] });
        await page.waitForTimeout(300);
        expect(await now(page)).toEqual(drawn);
      }).toPass();
    },
    "a measurement begun": async (page) => {
      await page.evaluate(() => window.DV.viewportGrid.controllers[0].setViewerToolMode("measure-length"));
      const [x, y] = await centre(page, 0);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 40, y + 20, { steps: 3 });
    },
    "a press that a handler stops": async (page) => {
      await page.evaluate(() => window.DV.root.querySelector(".viewport-area").addEventListener("pointerdown", (event) => event.stopImmediatePropagation(), true));
      await page.mouse.click(...(await centre(page, 0)));
    },
    "the same image opened by an extension": (page) =>
      page.evaluate(() => {
        const c = window.DV.viewportGrid.controllers[0];
        return c.applyViewState({ study: c.studyEntry.studyInstanceUID, sop: window.__s.now().sop, view: { window: { center: 77, width: 99 } } }, { byReader: true });
      }),
  };
  for (const [what, work] of Object.entries(WORK)) {
    test(`and the reader has begun: ${what}. The pane stays as it is`, async ({ page }) => {
      const asked = await waiting(page);
      await here(page);
      expect((await now(page)).sop).not.toBe(asked);
      await work(page);
      const before = await now(page);
      await comes(page, asked);
      expect(await now(page)).toEqual(before);
      expect(before.sop).not.toBe(asked);
      expect(await listeners(page)).toBe(0);
    });
  }

  const ELSEWHERE = {
    "a press in the other pane": async (page) => page.mouse.click(...(await centre(page, 1))),
    "a press in the other pane, then a key for it": async (page) => {
      await page.mouse.click(...(await centre(page, 1)));
      await page.keyboard.press("w");
    },
    "the mouse moved over the pane": async (page) => {
      const [x, y] = await centre(page, 0);
      await page.mouse.move(x, y);
      await page.mouse.move(x + 50, y + 50, { steps: 5 });
    },
    "a press and a key in the host's page": async (page) => {
      await page.evaluate(() => {
        const field = Object.assign(document.createElement("input"), { id: "of-the-host" });
        field.style.cssText = "position: fixed; left: 0; bottom: 0; z-index: 99999";
        document.body.append(field);
      });
      await page.locator("#of-the-host").click();
      await page.keyboard.press("w");
    },
  };
  for (const [what, work] of Object.entries(ELSEWHERE)) {
    test(`and nobody has touched the pane: ${what}. The image is shown when it comes`, async ({ page }) => {
      const asked = await waiting(page);
      await here(page);
      expect(await listeners(page)).toBe(6);
      await work(page);
      await comes(page, asked);
      await expect.poll(async () => (await now(page)).sop).toBe(asked);
      expect(await listeners(page)).toBe(0);
    });
  }

  for (const key of ["Alt", "Shift", "Control", "Meta"]) {
    test(`and ${key} is pressed alone: that is no input, and the image is shown when it comes`, async ({ page }) => {
      const asked = await waiting(page);
      await here(page);
      await page.mouse.move(...(await centre(page, 0)));
      await page.keyboard.press(key);
      expect(await listeners(page)).toBe(6);
      await comes(page, asked);
      await expect.poll(async () => (await now(page)).sop).toBe(asked);
    });
  }

  // The layout is set again while the button is down, so nothing but the drag's moves and its release come after it.
  const HELD = {
    "a pan drag": ["pan", false],
    "a pan drag that is released before the image comes": ["pan", true],
    "a measurement": ["measure-length", false],
  };
  for (const [what, [tool, isReleased]] of Object.entries(HELD)) {
    test(`and the layout is set in the middle of ${what}: the pane stays as it is`, async ({ page }) => {
      const asked = await waiting(page);
      await here(page);
      await page.evaluate((mode) => window.DV.viewportGrid.controllers[0].setViewerToolMode(mode), tool);
      const { sop } = await now(page);
      const [x, y] = await centre(page, 0);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 20, y + 10, { steps: 3 });
      await page.evaluate(() => window.__s.setAgain());
      await page.mouse.move(x + 40, y + 20, { steps: 3 });
      if (isReleased) await page.mouse.up();
      const before = await now(page);
      expect(before).toMatchObject({ sop, tool });
      await comes(page, asked);
      expect(await now(page)).toEqual(before);
      if (tool === "measure-length") expect(await page.evaluate(() => window.DV.viewportGrid.controllers[0].isHeld)).toBe(true);
      expect(await listeners(page)).toBe(0);
    });
  }

  test("and the layout is set in the middle of a drag in the other pane: the image is shown when it comes", async ({ page }) => {
    const asked = await waiting(page);
    await here(page);
    const [x, y] = await centre(page, 1);
    await page.evaluate(() => window.DV.viewportGrid.controllers[1].setViewerToolMode("pan"));
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y + 10, { steps: 3 });
    await page.evaluate(() => window.__s.setAgain());
    const [x0, y0] = await centre(page, 0);
    await page.mouse.move(x0, y0, { steps: 3 });
    await comes(page, asked);
    await expect.poll(async () => (await now(page)).sop).toBe(asked);
  });

  // Four of the series are here, and the picture of the one that it begins with is only given with s.give(): the pane has its
  // series and no picture yet.
  async function beforeFirstPicture(page) {
    await storagePage(page, { list: false });
    const { asked, first } = await page.evaluate(async () => {
      const s = window.__s;
      const { stack } = s.made;
      const [asked, first] = [stack[2].sop, stack[0].sop];
      s.study.list([], { listing: "partial", summary: s.summary });
      await s.open();
      const { source } = window.DV.viewportGrid.controllers[0];
      const { wsRequest } = source;
      const given = new Promise((resolve) => (s.give = resolve));
      s.held = 0;
      source.wsRequest = function (action, payload, options) {
        const ask = () => wsRequest.call(this, action, payload, options);
        if (!/^studies\.(render|image)/.test(action) || !JSON.stringify(payload).includes(`"${first}"`)) return ask();
        s.held += 1;
        return Object.assign(given.then(ask), { requestId: `held-${s.held}` });
      };
      const { layout } = s.session;
      const { screenId } = layout.get().screens[0];
      const panes = [{ study: s.made.studyUid, series: stack[2].series, sop: asked, view: "stack" }];
      await layout.set({ screens: [{ screenId, rows: 1, cols: 1, panes }] });
      s.study.list(s.made.objects, { listing: "complete", summary: s.summary, header: false });
      await s.study.arriveTogether(stack.map((o) => o.sop).filter((sop) => sop !== asked));
      s.now = () => ({ sop: layout.get().screens[0].panes[0].sop, tool: window.DV.viewportGrid.controllers[0].viewerToolMode });
      return { asked, first };
    });
    await expect.poll(() => count(page)).toBe(4);
    await expect.poll(() => page.evaluate(() => window.__s.held)).toBeGreaterThan(0);
    expect((await now(page)).sop).toBe(first);
    expect(await page.evaluate(() => window.__s.level(0))).toBe(null);
    return { asked, first };
  }
  const give = (page) => page.evaluate(() => window.__s.give());
  const isDrawn = (page) => expect.poll(() => page.evaluate(() => window.__s.level(0))).not.toBe(null);

  for (const isFirstLate of [false, true]) {
    test(`and the reader turns the wheel before the first picture is drawn: the pane stays, ${isFirstLate ? "the first one being later than the image" : "the image being later than the first one"}`, async ({ page }) => {
      const { asked, first } = await beforeFirstPicture(page);
      await page.mouse.move(...(await centre(page, 0)));
      await page.mouse.wheel(0, 120);
      await expect.poll(async () => (await now(page)).sop).not.toBe(first);
      await isDrawn(page);
      const before = await now(page);
      if (!isFirstLate) await give(page);
      await comes(page, asked);
      await give(page);
      await page.waitForTimeout(300);
      expect(await now(page)).toEqual(before);
    });
  }

  for (const isFirstLate of [false, true]) {
    test(`and the reader chooses a tool before the first picture is drawn: the pane stays, ${isFirstLate ? "the first one being later than the image" : "the image being later than the first one"}`, async ({ page }) => {
      const { asked, first } = await beforeFirstPicture(page);
      await page.locator("#btn-tool-window").click();
      if (!isFirstLate) await give(page);
      if (!isFirstLate) await isDrawn(page);
      await comes(page, asked);
      await give(page);
      await isDrawn(page);
      await page.waitForTimeout(300);
      expect(await now(page)).toEqual({ sop: first, tool: "window" });
    });
  }

  for (const isFirstLate of [false, true]) {
    test(`and nobody touches the pane: the image is shown, ${isFirstLate ? "the first one being later" : "after the first one"}`, async ({ page }) => {
      const { asked } = await beforeFirstPicture(page);
      if (!isFirstLate) await give(page);
      await comes(page, asked);
      await give(page);
      await expect.poll(async () => (await now(page)).sop).toBe(asked);
      await page.waitForTimeout(300);
      expect((await now(page)).sop).toBe(asked);
    });
  }

  test("and the one shown meanwhile is removed: the image is shown when it comes", async ({ page }) => {
    const asked = await waiting(page);
    await here(page);
    await page.evaluate(() => window.__s.study.remove(window.__s.now().sop));
    await expect.poll(() => count(page)).toBe(3);
    await page.evaluate((sop) => window.__s.arrive(sop), asked);
    await expect.poll(async () => (await now(page)).sop).toBe(asked);
  });

  const ENDS = {
    "another set()": () => window.__s.session.layout.set({ screens: [{ screenId: window.__s.session.layout.get().screens[0].screenId, rows: 1, cols: 1, panes: [] }] }),
    "the waiting pane is gone": () => window.DV.viewportGrid.setLayout("1x1"),
    "the session is closed": () => window.__s.session.close(),
  };
  for (const [what, end] of Object.entries(ENDS)) {
    test(`and ${what}: nothing listens any more`, async ({ page }) => {
      await waiting(page, { both: true });
      await here(page);
      // Only the second pane waits from now on.
      await page.mouse.click(...(await centre(page, 0)));
      expect(await listeners(page)).toBe(6);
      await page.evaluate(end);
      await expect.poll(() => listeners(page)).toBeLessThanOrEqual(0);
    });
  }

  // Both screens wait for the image: screen 1's pane, and that of screen 2's window.
  async function onTwoScreens(page) {
    await storagePage(page, { list: false });
    await addStation(page, { screens: ["2"] });
    const asked = await page.evaluate(async () => {
      const s = window.__s;
      s.study.list([], { listing: "partial", summary: s.summary });
      await s.open({ station: window.__station.host });
      const image = s.made.stack[2];
      const { layout } = s.session;
      for (const end = Date.now() + 8000; layout.get().screens.length < 2 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
      const panes = [{ study: s.made.studyUid, series: image.series, sop: image.sop, view: "stack" }];
      await layout.set({ screens: layout.get().screens.map(({ screenId }) => ({ screenId, rows: 1, cols: 1, panes })) });
      // Those that listen in the window of screen 2, from now on.
      const doc = window.__station.windows["2"].document;
      s.heard = [];
      const [add, remove] = [doc.addEventListener, doc.removeEventListener];
      const is = (type, options) => ["pointerdown", "wheel", "keydown"].includes(type) && !!(options && (options === true || options.capture));
      doc.addEventListener = function (type, fn, options) {
        if (is(type, options)) s.heard.push(type);
        return add.call(this, type, fn, options);
      };
      doc.removeEventListener = function (type, fn, options) {
        if (is(type, options)) s.heard.splice(s.heard.indexOf(type), 1);
        return remove.call(this, type, fn, options);
      };
      s.study.list(s.made.objects, { listing: "complete", summary: s.summary, header: false });
      await s.arrive(s.made.stack.map((o) => o.sop).filter((sop) => sop !== image.sop));
      s.sops = () => layout.get().screens.map((screen) => screen.panes[0].sop);
      s.counts = () => window.DV.viewportGrid.controllers.map((c) => (c.selectedSeries?.instances || []).length);
      return image.sop;
    });
    await expect.poll(() => page.evaluate(() => window.__s.counts())).toEqual([4, 4]);
    await expect.poll(() => page.evaluate(() => [...window.__s.heard].sort())).toEqual(["keydown", "pointerdown", "wheel"]);
    return { asked, two: await surfacePage(page.context(), "2") };
  }
  const sops = (page) => page.evaluate(() => window.__s.sops());

  test("and the reader has begun on another screen: that pane stays, the other shows the image", async ({ page }) => {
    const { asked, two } = await onTwoScreens(page);
    const before = await sops(page);
    await two.locator(".viewport-area").click();
    await page.evaluate((sop) => window.__s.arrive(sop), asked);
    await expect.poll(() => sops(page)).toEqual([asked, before[1]]);
    await page.waitForTimeout(500);
    expect(await sops(page)).toEqual([asked, before[1]]);
    expect(await page.evaluate(() => window.__s.heard)).toEqual([]);
  });

  // Lays out the main screen only: one pane with the single image.
  const setMain = (page) => page.evaluate(() => {
    const s = window.__s;
    const { study, series, sop } = { study: s.made.studyUid, ...s.made.single };
    return s.session.layout.set({ screens: [{ screenId: s.session.layout.get().screens[0].screenId, rows: 1, cols: 1, panes: [{ study, series, sop, view: "stack" }] }] });
  });
  const single = (page) => page.evaluate(() => window.__s.made.single.sop);

  test("and the layout is set for the main screen only: the other screen still waits for its image, and the main one doesn't", async ({ page }) => {
    const { asked } = await onTwoScreens(page);
    const before = await sops(page);
    await page.evaluate((sop) => window.__s.arrive(sop), await single(page));
    await setMain(page);
    await expect.poll(() => sops(page)).toEqual([await single(page), before[1]]);
    expect(await page.evaluate(() => [...window.__s.heard].sort())).toEqual(["keydown", "pointerdown", "wheel"]);
    await page.evaluate((sop) => window.__s.arrive(sop), asked);
    await expect.poll(() => sops(page)).toEqual([await single(page), asked]);
    expect(await page.evaluate(() => window.__s.heard)).toEqual([]);
  });

  test("and the reader has begun on the other screen before the layout is set for the main one: that pane stays", async ({ page }) => {
    const { asked, two } = await onTwoScreens(page);
    const before = await sops(page);
    await two.locator(".viewport-area").click();
    await page.evaluate((sop) => window.__s.arrive(sop), await single(page));
    await setMain(page);
    await expect.poll(() => sops(page)).toEqual([await single(page), before[1]]);
    await page.evaluate((sop) => window.__s.arrive(sop), asked);
    await page.waitForTimeout(800);
    expect(await sops(page)).toEqual([await single(page), before[1]]);
  });

  test("and a protocol was chosen before the layout is set for the main screen: the other one's wait is over", async ({ page }) => {
    await onTwoScreens(page);
    await page.evaluate(async () => {
      const { layout } = window.__s.session;
      const { screenId } = layout.get().screens[0];
      await Promise.all([layout.applyProtocol("builtin:mpr-quad"), layout.set({ screens: [{ screenId, rows: 1, cols: 1, panes: [] }] })]);
    });
    await expect.poll(() => page.evaluate(() => window.__s.heard)).toEqual([]);
  });

  for (const isLate of [false, true]) {
    test(`and the layout is set for the main screen while the other ${isLate ? "still reads the study" : "waits for its whole series"}: the other shows its image when it comes`, async ({ page }) => {
      await storagePage(page, { list: false });
      await addStation(page, { screens: ["2"] });
      await page.evaluate(async (late) => {
        const s = window.__s;
        s.study.list([], { listing: "partial", summary: s.summary });
        await s.open({ station: window.__station.host });
        const { layout } = s.session;
        for (const end = Date.now() + 8000; layout.get().screens.length < 2 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
        const [one, two] = layout.get().screens.map(({ screenId }) => screenId);
        const image = s.made.stack[2];
        const ofTwo = { screens: [{ screenId: two, rows: 1, cols: 1, panes: [{ study: s.made.studyUid, series: image.series, sop: image.sop, view: "stack" }] }] };
        const ofOne = { screens: [{ screenId: one, rows: 1, cols: 1, panes: [] }] };
        if (late) {
          const { studyStore } = window.DV.viewportGrid.controllers[0];
          const { getOrLoadStudy } = studyStore;
          let give = null;
          const given = new Promise((resolve) => (give = resolve));
          studyStore.getOrLoadStudy = function (...args) {
            studyStore.getOrLoadStudy = getOrLoadStudy;
            return given.then(() => getOrLoadStudy.apply(this, args));
          };
          const first = layout.set(ofTwo);
          await layout.set(ofOne);
          s.study.list(s.made.objects, { listing: "complete", summary: s.summary, header: false });
          await s.arrive(s.made.stack.map((o) => o.sop).filter((sop) => sop !== image.sop));
          for (const end = Date.now() + 8000; !studyStore.getEntry(s.made.studyUid).seriesList.some((x) => x.instances.length === 4) && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
          give();
          await first;
        } else {
          await layout.set(ofTwo);
          await layout.set(ofOne);
          s.study.list(s.made.objects, { listing: "complete", summary: s.summary, header: false });
        }
        s.sops = () => layout.get().screens.map((screen) => screen.panes[0].sop);
      }, isLate);
      const asked = await page.evaluate(() => window.__s.made.stack[2].sop);
      if (isLate) await expect.poll(async () => (await sops(page))[1]).not.toBe(asked);
      await page.evaluate((sop) => window.__s.arrive(sop), asked);
      await expect.poll(() => sops(page)).toEqual([undefined, asked]);
    });
  }

  test("and the other screen's window is closed: nothing listens in it any more, and the pane that is left shows the image", async ({ page }) => {
    const { asked } = await onTwoScreens(page);
    await page.evaluate(() => window.__station.windows["2"].close());
    await expect.poll(() => page.evaluate(() => window.__s.heard)).toEqual([]);
    await page.evaluate((sop) => window.__s.arrive(sop), asked);
    await expect.poll(() => sops(page)).toEqual([asked]);
  });
});
