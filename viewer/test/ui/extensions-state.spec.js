const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");
const { storagePage } = require("./storage-page");

// What an extension that writes about images keeps of them (docs/viewer.md "Extensions"): the view as it was, the
// measurements as values, and word of each change. The pure parts are node-tested (test/saved-view.test.js,
// test/annotation-values.test.js).

const FIRST = "1.2.826.0.1.3680043.10.1512.1";

// Puts in the page: __ext, an extension that hands out its session as __x and counts what it is told in __told; and
// __quiet(), which resolves once nothing was told for 300 ms.
const asExtension = () => {
  window.__told = [];
  window.__reads = {
    "view-changed": (s) => s.view.state(),
    "annotations-changed": (s) => s.annotations.list(),
    "key-images-changed": (s) => s.keyImages.list(),
  };
  window.__listen = (name) => window.__x.on(name, () => window.__told.push([name, window.__reads[name](window.__x)]));
  window.__ext = [{ id: "host.x", activate: ({ session }) => void (window.__x = session) }];
  window.__quiet = async () => {
    for (let n = -1; n !== window.__told.length; ) {
      n = window.__told.length;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  };
  // -> { shown, missing }
  window.__reopen = async (reference) => {
    let missing = [];
    const given = JSON.parse(JSON.stringify(reference));
    const shown = await window.__x.view.open(given, { onMissing: (parts) => (missing = parts) });
    return { shown, missing };
  };
};
const state = (page) => page.evaluate(() => window.__x.view.state());
const reopen = (page, reference) => page.evaluate((given) => window.__reopen(given), reference);
const told = (page, name) =>
  page.evaluate(async (wanted) => {
    await window.__quiet();
    return window.__told.splice(0).filter(([what]) => what === wanted).map(([, said]) => said);
  }, name);
const shownIn = (page) =>
  expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });

// Patient A's 12-slice CT in the pane.
async function openFiles(page) {
  await hostPage(page);
  await page.evaluate(asExtension);
  await page.evaluate((studyUid) => window.__host.open({ studyUid, extensions: window.__ext }), FIRST);
  await shownIn(page);
  await selectSeries(page, ".6");
}
const selectSeries = async (page, end) => {
  await page.evaluate(async ([study, uid]) => {
    const { DV } = globalThis;
    const at = DV.studyStore.getEntry(study).seriesList.findIndex((s) => s.seriesInstanceUID.endsWith(uid));
    await DV.viewportGrid.activateSeriesInPane(0, study, at);
  }, [FIRST, end]);
  await expect.poll(async () => (await state(page)).series).toContain(end);
  await shownIn(page);
};
// `run` with the active pane's controller.
const inPane = (page, run) => page.evaluate(`(${run})(globalThis.DV.viewportGrid.activeController)`);
const volumeIsThere = (page) =>
  expect.poll(() => inPane(page, "(c) => c.mprController.active && !c.mprController.buildingVolume && !!c.mprController.gpuMode"), { timeout: 30000 }).toBe(true);

test.describe("a view that is kept", () => {
  test("an image: its window, zoom, pan, rotation and flips are there again, and the saved text holds no more than JSON", async ({ page }) => {
    await openFiles(page);
    await inPane(page, `async (c) => {
      c.stepImageSelection(3);
      await c.updateWindowLevel(60, 220);
      Object.assign(c.viewerImageState, { zoom: 2, panX: 30, panY: -20, rotation: 90, flipH: true, invert: true });
      c.applyViewerImageState();
    }`);
    await expect.poll(async () => (await state(page)).window).toEqual({ center: 60, width: 220 });
    const kept = await state(page);
    expect(kept.view.version).toBe(1);
    await selectSeries(page, ".1");
    await inPane(page, "(c) => c.resetView()");
    expect(await reopen(page, { view: kept.view })).toEqual({ shown: true, missing: [] });
    const now = await state(page);
    expect(now).toMatchObject({ study: kept.study, series: kept.series, sop: kept.sop, window: kept.window });
    const pan = kept.view.view.pan;
    now.view.view.pan.forEach((v, i) => expect(v).toBeCloseTo(pan[i], 1));
    expect({ ...now.view.view, pan }).toEqual(kept.view.view);
  });

  test("an image is an image again from a plane", async ({ page }) => {
    await openFiles(page);
    const kept = await state(page);
    await inPane(page, '(c) => c.activateMpr("coronal")');
    await volumeIsThere(page);
    expect((await state(page)).sop).toBe(null);
    expect(await reopen(page, kept)).toEqual({ shown: true, missing: [] });
    const now = await state(page);
    expect([now.sop, now.view.view.mpr]).toEqual([kept.sop, null]);
  });

  test("an oblique plane: where it is, how it is turned, its slab and window", async ({ page }) => {
    await openFiles(page);
    await inPane(page, '(c) => c.activateMpr("coronal")');
    await volumeIsThere(page);
    await inPane(page, `(c) => {
      const m = c.mprController;
      m.rotate(25, 10);
      m.handleWheel(120);
      m.setSlabThickness(8);
      m.setSlabProjection("average");
      m.setWindowLevel(30, 300);
    }`);
    const kept = await state(page);
    const { mpr } = kept.view.view;
    expect(mpr).toMatchObject({ plane: "oblique", slabMm: 8, projection: "average" });
    await reopen(page, { series: kept.series });
    await inPane(page, "(c) => c.activateMpr(null)");
    await selectSeries(page, ".1");
    expect(await reopen(page, { view: kept.view })).toEqual({ shown: true, missing: [] });
    const now = await state(page);
    expect(now.series).toBe(kept.series);
    const flat = (m) => [...m.basis.flat(), ...m.origin];
    flat(now.view.view.mpr).forEach((v, i) => expect(v).toBeCloseTo(flat(mpr)[i], 3));
    expect(now.view.view.mpr).toEqual({ ...mpr, basis: now.view.view.mpr.basis, origin: now.view.view.mpr.origin });
    expect(now.view.view.window).toEqual(kept.view.view.window);
  });

  test("3D: the camera, the preset, the zoom and the crop", async ({ page }) => {
    await openFiles(page);
    await inPane(page, '(c) => c.activateMpr("3d")');
    await volumeIsThere(page);
    await inPane(page, `(c) => {
      const m = c.mprController;
      m.setVolumePreset(m.getVolumePresets().at(-1).id);
      m.rotate(30, 15);
      m.panVolume(20, 10);
      m.zoomVolumeBy(1.5);
      m.setVolumeCrop(m.getVolumeCropAxes().find(Boolean).id, "low", 0.25);
    }`);
    const kept = await state(page);
    expect(kept.view.view.mpr.vr.crop).toBeTruthy();
    await selectSeries(page, ".1");
    expect(await reopen(page, { view: kept.view })).toEqual({ shown: true, missing: [] });
    const { mpr } = (await state(page)).view.view;
    const flat = (m) => [...m.basis.flat(), ...m.origin, m.vr.spacingMm, ...m.vr.crop];
    flat(mpr).forEach((v, i) => expect(v).toBeCloseTo(flat(kept.view.view.mpr)[i], 2));
    expect([mpr.plane, mpr.vr.preset, mpr.vr.shading]).toEqual(["3d", kept.view.view.mpr.vr.preset, kept.view.view.mpr.vr.shading]);
  });

  test("a damaged or older one: what can be used of it, and what can't by name", async ({ page }) => {
    await openFiles(page);
    const kept = await state(page);
    const view = (change) => ({ view: { ...kept.view, view: { ...kept.view.view, ...change } } });
    expect(await reopen(page, view({ zoom: "big", rotation: 90 }))).toEqual({ shown: true, missing: ["zoom"] });
    expect((await state(page)).view.view.rotation).toBe(90);
    expect(await reopen(page, { view: { ...kept.view, version: 7 } })).toEqual({ shown: true, missing: ["version"] });
    expect((await state(page)).sop).toBe(kept.sop);
    const plane = { plane: "coronal", slabMm: 4, projection: "sum", basis: 5, origin: [0, 0, 0] };
    expect(await reopen(page, view({ mpr: plane }))).toEqual({ shown: true, missing: ["plane", "slab"] });
    const before = await state(page);
    for (const given of ["", 5, [], { version: 1 }, { version: 1, study: {}, series: [] }]) {
      const { shown, missing } = await reopen(page, { view: given });
      expect([shown, missing.includes("study"), missing.includes("series")], JSON.stringify(given)).toEqual([false, true, true]);
    }
    expect(await state(page)).toEqual(before);
    // A plane of a series that is no volume: the image, as it is drawn anew.
    await selectSeries(page, ".1");
    const flat = await state(page);
    const { shown, missing } = await reopen(page, { view: { ...flat.view, view: { ...flat.view.view, zoom: 3, mpr: { ...plane, projection: "mip" } } } });
    expect([shown, missing.includes("plane")]).toEqual([true, true]);
    expect((await state(page)).view.view.mpr).toBe(null);
  });

  test("never another study's images, or another image than its own", async ({ page }) => {
    await openFiles(page);
    const kept = await state(page);
    await inPane(page, "(c) => c.stepImageSelection(2)");
    await expect.poll(async () => (await state(page)).sop).not.toBe(kept.sop);
    const before = await state(page);
    const other = await page.evaluate((own) => [...globalThis.DV.viewportGrid.seriesPanel.panels.keys()].find((uid) => uid !== own), FIRST);
    const cases = [
      [{ view: { ...kept.view, study: "1.2.3" } }, ["study"]],
      [{ study: other, view: kept.view }, ["study"]],
      [{ study: FIRST, view: { ...kept.view, study: other } }, ["study"]],
      [{ view: { ...kept.view, study: null } }, ["study"]],
      [{ view: { ...kept.view, series: "1.2.3", sop: null } }, ["series"]],
      [{ view: { ...kept.view, sop: "1.2.3" } }, ["image"]],
      [{ sop: before.sop, view: kept.view }, ["image"]],
      [{ view: { ...kept.view, frame: 9 } }, ["image"]],
    ];
    for (const [reference, missing] of cases) {
      expect(await reopen(page, reference), JSON.stringify(reference)).toEqual({ shown: false, missing });
    }
    expect(await state(page)).toEqual(before);
  });
});

test.describe("an extension is told", () => {
  const listen = (page, ...names) => page.evaluate((all) => void all.map((name) => window.__listen(name)), names);

  test("of the view: once a turn, when it can be read, and not of what is the same", async ({ page }) => {
    await openFiles(page);
    await page.evaluate(() => window.__quiet());
    await listen(page, "view-changed");
    expect(await told(page, "view-changed")).toEqual([]);
    // Several changes in a turn: one word, with all of them.
    await inPane(page, `(c) => {
      for (const zoom of [1.5, 2, 2.5]) {
        Object.assign(c.viewerImageState, { zoom, rotation: 180 });
        c.applyViewerImageState();
      }
    }`);
    const zoomed = await told(page, "view-changed");
    expect(zoomed).toHaveLength(1);
    expect(zoomed[0].view.view).toMatchObject({ rotation: 180 });
    await inPane(page, "(c) => { c.applyViewerImageState(); c.paintToolbar(); }");
    expect(await told(page, "view-changed")).toEqual([]);
    const { sop } = await state(page);
    await page.keyboard.press("ArrowDown");
    const stepped = await told(page, "view-changed");
    expect(stepped.at(-1).sop).not.toBe(sop);
    expect(stepped.at(-1)).toEqual(await state(page));
    // Another pane, and another layout.
    await page.evaluate(() => globalThis.DV.viewportGrid.setLayout("2x2"));
    const now = await told(page, "view-changed");
    expect(now.at(-1)).toEqual(await state(page));
    await page.evaluate(() => globalThis.DV.viewportGrid.setActiveIndex(globalThis.DV.viewportGrid.activeIndex ? 0 : 1));
    expect((await told(page, "view-changed")).at(-1).pane).toBe((await state(page)).pane);
  });

  test("of a plane that is moved, turned or given a slab, and of a volume that is turned", async ({ page }) => {
    await openFiles(page);
    await inPane(page, '(c) => c.activateMpr("coronal")');
    await volumeIsThere(page);
    await listen(page, "view-changed");
    await told(page, "view-changed");
    const steps = ["m.rotate(10, 0)", "m.handleWheel(120)", "m.setSlabThickness(6)", "m.setWindowLevel(10, 90)"];
    for (const step of steps) {
      await inPane(page, `(c) => { const m = c.mprController; ${step}; }`);
      const said = await told(page, "view-changed");
      expect(said.length, step).toBeGreaterThan(0);
      expect(said.at(-1), step).toEqual(await state(page));
    }
    await inPane(page, '(c) => c.activateMpr("3d")');
    await volumeIsThere(page);
    await told(page, "view-changed");
    for (const step of ["m.rotate(10, 0)", "m.panVolume(9, 9)", "m.zoomVolumeBy(1.2)", "m.setVolumeShading(!m.vrShading)"]) {
      await inPane(page, `(c) => { const m = c.mprController; ${step}; }`);
      const said = await told(page, "view-changed");
      expect(said.length, step).toBeGreaterThan(0);
      expect(said.at(-1), step).toEqual(await state(page));
    }
  });

  test("of key images and measurements, each by itself, until it ends it", async ({ page }) => {
    await openFiles(page);
    await page.evaluate(() => {
      window.__off = window.__listen("key-images-changed");
      window.__listen("annotations-changed");
    });
    await page.keyboard.press("k");
    const { sop } = await state(page);
    expect((await told(page, "key-images-changed")).map((list) => list.map((k) => k.sop))).toEqual([[sop]]);
    await page.evaluate(() => globalThis.DV.KeyImages.setItems([]));
    expect(await told(page, "key-images-changed")).toEqual([[]]);
    await page.evaluate(() => window.__off());
    await page.keyboard.press("k");
    expect(await told(page, "key-images-changed")).toEqual([]);

    await page.keyboard.press("m");
    const box = await page.locator("#viewer .viewport-area").first().boundingBox();
    await page.mouse.move(box.x + 200, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + 300, box.y + 200, { steps: 4 });
    await page.mouse.up();
    const said = await told(page, "annotations-changed");
    const [made] = said.at(-1);
    expect(made).toMatchObject({ kind: "measurement", state: "ready", values: [{ name: "length", unit: "mm" }] });
    expect("patient" in made, "these files have no frame of reference").toBe(false);
    await page.evaluate((id) => globalThis.DV.studyStore.getMeasurementStore().remove(id), made.id);
    expect(await told(page, "annotations-changed")).toEqual([[]]);
  });

  test("by a listener that fails the others are still told, and the viewer goes on", async ({ page, consoleErrors }) => {
    consoleErrors.allow(/extension "host\.bad" is switched off/);
    await openFiles(page);
    await page.evaluate(() => window.__host.session.close());
    await page.evaluate(async (studyUid) => {
      const bad = {
        id: "host.bad",
        activate: ({ session }) => void session.on("view-changed", () => {
          throw new Error("no");
        }),
      };
      await window.__host.open({ studyUid, extensions: [bad, ...window.__ext] });
    }, FIRST);
    await shownIn(page);
    await selectSeries(page, ".6");
    await listen(page, "view-changed");
    await page.keyboard.press("ArrowDown");
    expect((await told(page, "view-changed")).at(-1)).toEqual(await state(page));
    await expect(page.locator("#viewer #extensions-status")).toContainText("host.bad");
  });

  test("nothing after the viewer closed", async ({ page }) => {
    await openFiles(page);
    await listen(page, "view-changed", "annotations-changed", "key-images-changed");
    await told(page, "view-changed");
    const after = await page.evaluate(async () => {
      const { activeController: c } = globalThis.DV.viewportGrid;
      c.viewerImageState.zoom = 3;
      c.applyViewerImageState();
      await window.__host.session.close();
      await window.__quiet();
      return window.__told;
    });
    expect(after).toEqual([]);
  });
});

test.describe("a study that changes", () => {
  // A region on the stack's first image, with its statistics.
  async function measured(page) {
    await storagePage(page);
    await page.evaluate(asExtension);
    await page.evaluate(async () => {
      const s = window.__s;
      await s.arrive(s.made.objects.map((o) => o.sop));
      await s.open({ extensions: window.__ext });
      window.__listen("annotations-changed");
    });
    await shownIn(page);
    await page.evaluate(() => {
      const { DV, DVMeasurements } = globalThis;
      const c = DV.viewportGrid.activeController;
      const image = c.getSelectedImageInstance();
      const metadata = DV.findInstanceMetadataInStudy(c.studyEntry.metadata, image.seriesInstanceUID, image.sopInstanceUID);
      DV.studyStore.getMeasurementStore().add({
        type: "rect", space: "image", studyUid: c.studyEntry.studyInstanceUID, seriesUid: image.seriesInstanceUID, sopUid: image.sopInstanceUID,
        sopClassUid: image.sopClassUID, frameIndex: 0, frameCount: 1, modality: "CT", points: [[2, 2], [6, 6]], cal: DVMeasurements.resolveCalibration(metadata), stats: null, statsState: null,
      });
      c._renderMeasurements();
    });
    await expect.poll(async () => (await list(page))[0].statistics.state).toBe("ready");
    await told(page, "annotations-changed");
  }
  const list = (page) => page.evaluate(() => window.__x.annotations.list());

  test("a measurement's numbers go with the image they are of, and come from the new one", async ({ page }) => {
    await measured(page);
    const [{ statistics, sop, values, patient }] = await list(page);
    expect(statistics.unit).toBe("[hnsf'U]");
    expect(values[0]).toMatchObject({ name: "area" });
    const [a, b, c] = patient.points;
    const apart = (p, q) => Math.hypot(...p.map((v, i) => v - q[i]));
    expect(patient.points).toHaveLength(4);
    expect(apart(a, b) * apart(b, c)).toBeCloseTo(values[0].value, 1);
    // In the same turn already there is no old number.
    const at = await page.evaluate((uid) => {
      const s = window.__s;
      const old = s.made.objects.find((o) => o.sop === uid);
      s.other = s.synthetic.syntheticImage({ study: old.study, series: old.series, sop: old.sop, number: 1, levels: [200] });
      s.study.replace(s.other);
      return new Promise((resolve) => setTimeout(() => resolve(window.__x.annotations.list()), 0));
    }, sop);
    expect(at[0]).toMatchObject({ state: "replaced", values: [], statistics: { state: "replaced" } });
    expect("patient" in at[0]).toBe(false);
    const said = await told(page, "annotations-changed");
    expect(said[0][0].state).toBe("replaced");
    await page.evaluate(() => window.__s.arrive(window.__s.other.sop));
    await expect.poll(async () => (await list(page))[0].statistics.mean).toBeGreaterThan(statistics.mean + 30);
    for (const [{ state: is, statistics: now }] of await told(page, "annotations-changed")) {
      if (is === "ready" && now.state === "ready") expect(now.mean).toBeGreaterThan(statistics.mean + 30);
    }
  });

  test("withdrawn, removed: said so, without a number", async ({ page }) => {
    await measured(page);
    const [{ sop }] = await list(page);
    await page.evaluate((uid) => window.__s.study.withdraw(uid), sop);
    await expect.poll(async () => (await list(page))[0].state).toBe("withdrawn");
    expect((await list(page))[0].values).toEqual([]);
    await page.evaluate((uid) => window.__s.arrive(uid), sop);
    await expect.poll(async () => (await list(page))[0].statistics.state).toBe("ready");
    await page.evaluate((uid) => window.__s.study.remove(uid), sop);
    await expect.poll(async () => ((await list(page))[0] || { state: "withdrawn", values: [] })).toMatchObject({ state: "withdrawn", values: [] });
  });

  test("a corrected weight: never an SUV by the old one", async ({ page }) => {
    await storagePage(page);
    await page.evaluate(asExtension);
    const weigh = (kg) => ({ "00101030": { vr: "DS", Value: [String(kg)] } });
    await page.evaluate(async (weight) => {
      const s = window.__s;
      const one = (vr, value) => ({ vr, Value: [value] });
      const series = s.synthetic.uid(1, 4);
      const image = s.synthetic.syntheticImage({ study: s.made.studyUid, series, sop: `${series}.1`, number: 1, seriesNumber: 4, levels: [200] });
      s.pet = s.variant(image, {
        ...weight,
        "00080060": one("CS", "PT"), "00541001": one("CS", "BQML"), "00541102": one("CS", "ADMIN"),
        "00540016": { vr: "SQ", Value: [{ "00181074": one("DS", "1000000") }] },
      });
      s.study.list([s.pet], {});
      await s.arrive([...s.made.objects.map((o) => o.sop), s.pet.sop]);
      await s.open({ extensions: window.__ext });
      await window.__x.view.open({ series });
      const { DV, DVMeasurements } = globalThis;
      const c = DV.viewportGrid.activeController;
      const metadata = DV.findInstanceMetadataInStudy(c.studyEntry.metadata, s.pet.series, s.pet.sop);
      DV.studyStore.getMeasurementStore().add({
        type: "rect", space: "image", studyUid: s.pet.study, seriesUid: series, sopUid: s.pet.sop, sopClassUid: s.pet.sopClass, frameIndex: 0, frameCount: 1,
        modality: "PT", points: [[2, 2], [6, 6]], cal: DVMeasurements.resolveCalibration(metadata), stats: null, statsState: null,
      });
    }, weigh(50));
    await shownIn(page);
    await inPane(page, "(c) => c._renderMeasurements()");
    await expect.poll(async () => (await list(page))[0].statistics.unit).toBe("g/ml{SUVbw}");
    const [{ statistics: { mean } }] = await list(page);
    const states = await page.evaluate(async (weight) => {
      const s = window.__s;
      s.study.header(s.pet.sop, { ...s.pet.header, ...weight });
      const seen = [];
      for (const end = performance.now() + 3000; performance.now() < end; ) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const [{ state: is, statistics }] = window.__x.annotations.list();
        const now = `${is} ${statistics.mean}`;
        if (seen.at(-1) !== now) seen.push(now);
      }
      return seen;
    }, weigh(100));
    expect(states).toEqual(["waiting undefined", `ready ${2 * mean}`]);
  });

  test("a view without a window of its own takes back the one that the reader gave since", async ({ page }) => {
    await storagePage(page);
    await page.evaluate(asExtension);
    await page.evaluate(async () => {
      const s = window.__s;
      const series = s.synthetic.uid(1, 4);
      const image = s.synthetic.syntheticImage({ study: s.made.studyUid, series, sop: `${series}.1`, number: 1, seriesNumber: 4, levels: [90] });
      const { "00281050": center, "00281051": width, ...header } = image.header;
      s.study.list([s.variant({ ...image, header }, {})], {});
      await s.arrive([...s.made.objects.map((o) => o.sop), image.sop]);
      await s.open({ extensions: window.__ext });
      await window.__x.view.open({ series });
    });
    await shownIn(page);
    const kept = await state(page);
    expect(kept.view.view.window).toBe(null);
    await inPane(page, "(c) => c.updateWindowLevel(5, 10)");
    await expect.poll(async () => (await state(page)).view.view.window).toEqual({ center: 5, width: 10 });
    expect(await reopen(page, { view: kept.view })).toEqual({ shown: true, missing: [] });
    expect((await state(page)).view.view.window).toBe(null);
  });

  test("the next study: who listened to the one before isn't told of it, and who listens anew is", async ({ page }) => {
    await measured(page);
    const events = await page.evaluate(async () => {
      const s = window.__s;
      const { syntheticStudy, summaryOf } = s.synthetic;
      const made = syntheticStudy(2);
      const study = s.storage.study(made.studyUid);
      study.list(made.objects, { listing: "complete", summary: summaryOf(made.studyUid, made.objects) });
      for (const { sop } of made.objects) await study.arrive(sop);
      window.__listen("view-changed");
      window.__kept = window.__x.view.state();
      await window.__quiet();
      window.__told.length = 0;
      await s.session.openStudy(made.studyUid);
      await window.__quiet();
      return window.__told.splice(0);
    });
    expect(events).toEqual([]);
    await shownIn(page);
    // The view of the one before shows nothing here.
    const kept = await page.evaluate(() => window.__kept);
    expect(await reopen(page, { view: kept.view })).toEqual({ shown: false, missing: ["study"] });
    await page.evaluate(() => window.__listen("view-changed"));
    await page.keyboard.press("ArrowDown");
    const said = await told(page, "view-changed");
    expect(said.length).toBeGreaterThan(0);
    expect(said.at(-1)).toEqual(await state(page));
  });
});
