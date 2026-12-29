const { test, expect } = require("./fixtures");
const { hostPage } = require("./host-page");
const { storagePage } = require("./storage-page");
const path = require("node:path");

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
// The synthetic study over a storage, all of it here, with the extension; its stack in the pane.
async function openStorage(page, options = {}) {
  await storagePage(page);
  await page.evaluate(asExtension);
  await page.evaluate(async (given) => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open({ ...given, extensions: window.__ext });
  }, options);
  await shownIn(page);
}
// Two slides of a study in the pane's viewer: series 2 has two levels, two focal planes and two optical paths.
async function openSlides(page) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  const sizes = { columns: 1024, rows: 768, tile: 256 };
  const files = [
    ...F.syntheticSlide(wasm, { ...sizes, levels: [1], series: 1 }).map((f) => ({ ...f, name: `1/${f.name}` })),
    ...F.syntheticSlide(wasm, { ...sizes, levels: [1, 4], opticalPaths: 2, focalPlanes: 2, series: 2 }).map((f) => ({ ...f, name: `2/${f.name}` })),
  ];
  await hostPage(page);
  await page.evaluate(asExtension);
  await page.evaluate(async ([given, studyUid]) => {
    const { FileListProvider } = await import(window.__host.module.replace(/index\.js$/, "core/providers/index.js"));
    const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const provider = new FileListProvider(given.map((f) => new File([bytes(f.base64)], f.name.split("/").pop())), { paths: given.map((f) => f.name) });
    await window.__host.open({ studyUid, provider, extensions: window.__ext });
  }, [files.map((f) => ({ name: f.name, base64: Buffer.from(f.bytes).toString("base64") })), F.SLIDE_STUDY]);
  await showSlide(page, 2);
}
const showSlide = async (page, n) => {
  await page.evaluate((end) => {
    const { DV } = globalThis;
    const c = DV.viewportGrid.activeController;
    return DV.viewportGrid.activateSeriesInPane(0, c.studyEntry.studyInstanceUID, c.studyEntry.seriesList.findIndex((s) => s.seriesInstanceUID.endsWith(end)));
  }, `.${n}`);
  await expect.poll(async () => {
    const { series, view } = await state(page);
    return !!view && !!view.slide && series.endsWith(`.${n}`);
  }, { timeout: 30000 }).toBe(true);
};
const inPane = (page, run) => page.evaluate(`(${run})(globalThis.DV.viewportGrid.activeController)`);
// 100 px to the right, with the tool that is chosen.
const drag = async (page) => {
  const box = await page.locator("#viewer .viewport-area").first().boundingBox();
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 200, { steps: 4 });
  await page.mouse.up();
};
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

  test("an annotation in an oblique plane has the view it was drawn in, which opens that plane again", async ({ page }) => {
    await openFiles(page);
    const image = await state(page);
    await inPane(page, '(c) => c.activateMpr("coronal")');
    await volumeIsThere(page);
    await inPane(page, "(c) => { c.mprController.rotate(25, 10); c.mprController.handleWheel(120); c.mprController.setSlabThickness(8); }");
    const { view: drawnIn } = await state(page);
    expect(drawnIn.view.mpr.plane).toBe("oblique");
    await page.keyboard.press("m");
    await drag(page);
    const list = () => page.evaluate(() => window.__x.annotations.list());
    await expect.poll(async () => (await list()).length).toBe(1);
    const [{ view, study, series, sop }] = await list();
    expect([view.study, view.series, sop]).toEqual([study, series, undefined]);
    expect(view.view).toEqual(drawnIn.view);

    await inPane(page, "(c) => { c.mprController.rotate(-40, 15); c.mprController.setSlabThickness(0); }");
    expect((await state(page)).view.view.mpr).not.toEqual(view.view.mpr);
    await inPane(page, "(c) => c.activateMpr(null)");
    await selectSeries(page, ".1");
    expect(await reopen(page, { view })).toEqual({ shown: true, missing: [] });
    const { mpr } = (await state(page)).view.view;
    const flat = (m) => [...m.basis.flat(), ...m.origin];
    flat(mpr).forEach((v, i) => expect(v).toBeCloseTo(flat(view.view.mpr)[i], 3));
    expect({ ...mpr, basis: 0, origin: 0 }).toEqual({ ...view.view.mpr, basis: 0, origin: 0 });
    // One on an image has its image.
    expect(await reopen(page, image)).toEqual({ shown: true, missing: [] });
    await page.keyboard.press("m");
    await drag(page);
    await expect.poll(async () => (await list()).length).toBe(2);
    expect((await list()).map((a) => ["view" in a, "sop" in a])).toEqual([[true, false], [false, true]]);
  });

  test("of the pane that is named: its number, or the place that it shows", async ({ page }) => {
    await openFiles(page);
    const of = (pane) => page.evaluate((at) => window.__x.view.state(at), pane);
    await page.evaluate(() => globalThis.DV.viewportGrid.setLayout("1x2"));
    await expect.poll(async () => (await state(page)).layout).toBe("1x2");
    const active = await state(page);
    expect(active.pane).toBe(0);
    expect(await of(0)).toEqual(active);
    expect(await of(null)).toEqual(active);
    expect(await of(7)).toBe(null);
    const other = await of(1);
    expect([other.pane, other.layout]).toEqual([1, "1x2"]);
    expect(other.series).not.toBe(active.series);
    await inPane(page, "(c) => c.stepImageSelection(1)");
    const now = await state(page);
    expect(now.sop).not.toBe(active.sop);
    expect(await of(active), "the pane shows another image").toBe(null);
    expect(await of(now)).toEqual(now);
    expect(await of(1)).toEqual(other);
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

  test("a plane or a camera that nothing of the volume is before, or that is of another frame of reference, isn't opened", async ({ page }) => {
    await openStorage(page);
    for (const [plane, part, off] of [["coronal", "plane", [0, 5000, 0]], ["3d", "camera", [5000, 0, 0]]]) {
      await inPane(page, `(c) => c.activateMpr("${plane}")`);
      await volumeIsThere(page);
      const { view: kept } = await state(page);
      expect(kept.frameOfReference, plane).toMatch(/^[0-9.]+$/);
      expect(kept.view.mpr.plane).toBe(plane);
      const { origin } = kept.view.mpr;
      const moved = { ...kept, view: { ...kept.view, mpr: { ...kept.view.mpr, origin: origin.map((v, i) => v + off[i]) } } };
      await inPane(page, "(c) => c.exitMpr()");
      const before = await state(page);
      for (const view of [moved, { ...kept, frameOfReference: "1.2.3" }, { ...kept, frameOfReference: null }]) {
        expect(await reopen(page, { view }), plane).toEqual({ shown: false, missing: [part] });
      }
      expect(await state(page)).toEqual(before);
      expect(await reopen(page, { view: kept })).toEqual({ shown: true, missing: [] });
      await inPane(page, "(c) => c.exitMpr()");
    }
  });

  test("a plane of a series that was replaced by one in another frame of reference isn't opened in that", async ({ page }) => {
    await openStorage(page);
    await inPane(page, '(c) => c.activateMpr("coronal")');
    await volumeIsThere(page);
    const { view: kept } = await state(page);
    await inPane(page, "(c) => c.exitMpr()");
    await page.evaluate(async () => {
      const s = window.__s;
      for (const image of s.made.stack) {
        const other = s.variant(image, { "00200052": { vr: "UI", Value: ["1.2.826.0.1.3680043.10.1512.99"] } });
        s.study.replace(other);
        await s.arrive(other.sop);
      }
    });
    await expect.poll(async () => (await state(page)).view.frameOfReference).toContain(".99");
    await shownIn(page);
    await expect.poll(() => reopen(page, { view: kept })).toEqual({ shown: false, missing: ["plane"] });
    expect((await state(page)).view.view.mpr).toBe(null);
  });

  // The stack with a PET over it, in a pane by itself. -> the PET's series
  async function openFused(page, look) {
    await storagePage(page);
    await page.evaluate(asExtension);
    const pet = await page.evaluate(async () => {
      const s = window.__s;
      const { synthetic, made } = s;
      const extra = Array.from({ length: 5 }, (_, i) => s.variant(
        synthetic.syntheticImage({ study: made.studyUid, series: synthetic.uid(1, 4), sop: synthetic.uid(1, 4, i + 1), number: i + 1, seriesNumber: 4, levels: [200], seriesDescription: "PET" }),
        { "00080060": { vr: "CS", Value: ["PT"] }, "00200052": made.stack[0].header["00200052"] }));
      s.study.list(extra, {});
      await s.arrive([...made.objects, ...extra].map((o) => o.sop));
      await s.open({ extensions: window.__ext });
      window.__pet = extra;
      return extra[0].series;
    });
    await shownIn(page);
    await page.evaluate(async (more) => {
      const { DV } = globalThis;
      DV.viewportGrid.toggleMaximize(DV.viewportGrid.controllers[0]);
      const c = DV.viewportGrid.activeController;
      const f = DV.PaneFusion.for(c);
      f.setBaseColormap(more.base);
      await f.startOverlay(c.studyEntry, c.studyEntry.seriesList.find((series) => series.modality === "PT"));
      f.setOverlayColormap(more.colormap);
      f.setOpacity(more.opacity);
      f.setOverlayWindow(more.window);
    }, look);
    return pet;
  }
  const LOOK = { base: null, colormap: "jet", opacity: 0.35, window: { low: 20, width: 250 } };

  test("a fusion: which series is over it, its colours, opacity and window; taken off, and said where it can't be", async ({ page }) => {
    const pet = await openFused(page, LOOK);
    const kept = await state(page);
    expect(kept.view.fusion).toMatchObject({ base: null, overlay: { study: kept.study, series: pet, colormap: LOOK.colormap, opacity: LOOK.opacity, window: LOOK.window, hidden: false } });
    const plain = { ...kept.view, fusion: null };
    expect(await reopen(page, { view: plain })).toEqual({ shown: true, missing: [] });
    expect((await state(page)).view.fusion).toBe(null);
    const { fusion: left, ...older } = kept.view;
    for (const [view, missing] of [[kept.view, []], [older, []], [{ ...kept.view, fusion: { ...left, overlay: { ...left.overlay, hidden: true } } }, []]]) {
      expect(await reopen(page, { view })).toEqual({ shown: true, missing });
      expect((await state(page)).view.fusion).toEqual((view.fusion || left));
    }
    // In a plane too.
    await inPane(page, '(c) => c.activateMpr("coronal")');
    await volumeIsThere(page);
    const plane = await state(page);
    expect(plane.view.fusion.overlay.series).toBe(pet);
    await inPane(page, "(c) => { c._fusion.stop(); c.exitMpr(); }");
    expect(await reopen(page, { view: plane.view })).toEqual({ shown: true, missing: [] });
    expect((await state(page)).view.fusion).toEqual(plane.view.fusion);
    // Never another one's.
    for (const change of [{ series: "1.2.3" }, { study: "1.2.3" }, { series: kept.series, sop: kept.sop }]) {
      const view = { ...kept.view, fusion: { ...left, overlay: { ...left.overlay, ...change } } };
      expect(await reopen(page, { view }), JSON.stringify(change)).toEqual({ shown: true, missing: ["fusion"] });
      expect((await state(page)).view.fusion).toBe(null);
    }
    expect(await reopen(page, { view: { ...kept.view, fusion: { base: "no-such", overlay: null } } })).toEqual({ shown: true, missing: ["fusion"] });
  });

  test("a fusion whose series isn't all here: the image is shown, and that is said", async ({ page }) => {
    await openFused(page, LOOK);
    const { view } = await state(page);
    await inPane(page, "(c) => c._fusion.removeOverlay()");
    await page.evaluate(() => window.__s.study.withdraw(window.__pet[4].sop));
    const { shown, missing } = await reopen(page, { view });
    expect([shown, missing]).toEqual([true, ["fusion"]]);
  });

  test("a fusion that the reader changes is another view", async ({ page }) => {
    await openFused(page, LOOK);
    await page.evaluate(() => window.__listen("view-changed"));
    for (const step of ["f.setOpacity(0.7)", 'f.setOverlayColormap("pet")', "f.toggleHidden()", "f.removeOverlay()"]) {
      await told(page, "view-changed");
      await inPane(page, `(c) => { const f = c._fusion; ${step}; }`);
      const said = await told(page, "view-changed");
      expect(said.length, step).toBeGreaterThan(0);
      expect(said.at(-1), step).toEqual(await state(page));
    }
  });

  test("a plane is the same without the image that was under it", async ({ page }) => {
    await openFiles(page);
    await inPane(page, '(c) => c.activateMpr("sagittal")');
    await volumeIsThere(page);
    const { view: kept } = await state(page);
    await selectSeries(page, ".1");
    expect(await reopen(page, { view: { ...kept, sop: "1.2.3" } })).toEqual({ shown: true, missing: [] });
    expect((await state(page)).view.view.mpr.plane).toBe("sagittal");
  });

  test("a window beside it is used instead of its own; a grid of tiles is said to be missing, and its first image is shown", async ({ page }) => {
    await openFiles(page);
    const kept = await state(page);
    expect(await reopen(page, { view: kept.view, window: { center: 11, width: 77 } })).toEqual({ shown: true, missing: [] });
    expect((await state(page)).window).toEqual({ center: 11, width: 77 });
    await inPane(page, '(c) => c.setTileGrid("2x2")');
    await expect.poll(async () => (await state(page)).view.tiles).toBe("2x2");
    const tiled = await state(page);
    expect(await reopen(page, { view: kept.view })).toEqual({ shown: true, missing: [] });
    expect((await state(page)).view.tiles, "an image is no grid of tiles").toBe(null);
    await selectSeries(page, ".1");
    expect(await reopen(page, { view: tiled.view })).toEqual({ shown: true, missing: ["tiles"] });
    const now = await state(page);
    expect([now.view.tiles, now.sop]).toEqual([null, tiled.view.sop]);
  });

  test("of an image that was taken back: the pane waits for it, and that is said", async ({ page }) => {
    await openStorage(page);
    const { view: kept, sop } = await state(page);
    await page.evaluate((uid) => window.__s.study.withdraw(uid), sop);
    await expect.poll(() => inPane(page, "(c) => c.waitsForImage")).toBe(true);
    const { missing } = await reopen(page, { view: kept });
    expect(missing).toContain("image");
  });

  test("an open() of an extension that was switched off meanwhile moves nothing", async ({ page, consoleErrors }) => {
    consoleErrors.allow(/extension "host\.bad" is switched off/);
    await openFiles(page);
    await page.evaluate(() => window.__host.session.close());
    await page.evaluate(async (studyUid) => {
      const bad = {
        id: "host.bad",
        activate: ({ session }) => {
          window.__bad = session;
          session.on("key-images-changed", () => {
            throw new Error("no");
          });
        },
      };
      await window.__host.open({ studyUid, extensions: [bad, ...window.__ext] });
    }, FIRST);
    await shownIn(page);
    await selectSeries(page, ".6");
    const before = await state(page);
    const answer = await page.evaluate(async () => {
      const { DV } = globalThis;
      const { getOrLoadStudy } = DV.studyStore;
      let go;
      const held = new Promise((resolve) => (go = resolve));
      DV.studyStore.getOrLoadStudy = async (...given) => (await held, getOrLoadStudy.apply(DV.studyStore, given));
      const series = DV.viewportGrid.activeController.studyEntry.seriesList.find((s) => s.seriesInstanceUID.endsWith(".1")).seriesInstanceUID;
      const asked = window.__bad.view.open({ series });
      DV.KeyImages.toggleActive(); // switches it off
      await new Promise((resolve) => setTimeout(resolve, 100));
      DV.studyStore.getOrLoadStudy = getOrLoadStudy;
      go();
      return asked;
    });
    await expect(page.locator("#viewer #extensions-status")).toContainText("host.bad");
    expect(answer).toBe(false);
    const now = await state(page);
    expect([now.series, now.sop]).toEqual([before.series, before.sop]);
  });

  test("a slide: its place, level, focal plane and optical path; one that it doesn't have is named", async ({ page }) => {
    await openSlides(page);
    await inPane(page, `(c) => c.slideViewport.applySlideView({ centerX: 300, centerY: 200, scale: 0.5, level: 1, focalPlane: 1, opticalPath: 1, rotation: 90, flipH: true })`);
    const { view: kept, sop } = await state(page);
    expect([kept.sop, kept.view]).toEqual([sop, null]);
    expect(kept.slide).toMatchObject({ level: 1, focalPlane: 1, opticalPath: 1, flipH: true });
    await showSlide(page, 1);
    expect(await reopen(page, { view: kept })).toEqual({ shown: true, missing: [] });
    const now = (await state(page)).view.slide;
    for (const [name, value] of Object.entries(kept.slide)) {
      if (typeof value === "number") expect(now[name], name).toBeCloseTo(value, 3);
      else expect(now[name], name).toBe(value);
    }
    for (const change of [{ level: 7 }, { focalPlane: 9 }, { opticalPath: 9 }]) {
      const view = { ...kept, slide: { ...kept.slide, ...change } };
      expect(await reopen(page, { view }), JSON.stringify(change)).toEqual({ shown: true, missing: ["slide"] });
    }
    // Its slide could not be opened.
    await inPane(page, `(c) => {
      c.slideViewport._active = false;
      c.applyViewState = async () => false;
    }`);
    expect(await reopen(page, { view: kept })).toEqual({ shown: false, missing: ["slide"] });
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
    const now = await state(page);
    expect([now.view.view.mpr, now.view.view.zoom], "a plane's zoom is no image's").toEqual([null, 1]);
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

  test("of a grid of tiles, and of a slide that is moved", async ({ page }) => {
    await openFiles(page);
    await listen(page, "view-changed");
    for (const step of ['c.setTileGrid("2x2")', "c.stepImageSelection(4)", 'c.setTileGrid("1x1")']) {
      await told(page, "view-changed");
      await inPane(page, `(c) => void (${step})`);
      const said = await told(page, "view-changed");
      expect(said.length, step).toBeGreaterThan(0);
      expect(said.at(-1), step).toEqual(await state(page));
    }
    await page.evaluate(() => window.__host.session.close());
    await openSlides(page);
    await listen(page, "view-changed");
    for (const step of ["s.zoomTo(0.7)", "s.rotate(90)", 's.flip("h")', "s.applySlideView({ level: 1 })", "s.applySlideView({ focalPlane: 1 })", "s.centerOn(50, 60)"]) {
      await told(page, "view-changed");
      await inPane(page, `(c) => { const s = c.slideViewport; ${step}; }`);
      const said = await told(page, "view-changed");
      expect(said.length, step).toBeGreaterThan(0);
      expect(said.at(-1), step).toEqual(await state(page));
    }
  });

  test("of key images that the host's config takes away or gives back", async ({ page }) => {
    await openFiles(page);
    await page.keyboard.press("k");
    await expect.poll(() => page.evaluate(() => window.__x.keyImages.list().length)).toBe(1);
    await listen(page, "key-images-changed");
    const allow = (keyImages) => page.evaluate((on) => window.__host.session.configure({ allow: { keyImages: on } }), keyImages);
    await allow(false);
    expect(await told(page, "key-images-changed")).toEqual([[]]);
    await allow(true);
    expect((await told(page, "key-images-changed")).map((list) => list.length)).toEqual([1]);
  });

  test("of both changes of a turn, when the listener of the first one makes another listen to the second", async ({ page }) => {
    await openFiles(page);
    const names = await page.evaluate(async () => {
      const said = [];
      const { DV } = globalThis;
      const image = window.__x.view.state();
      let more = null;
      window.__x.on("annotations-changed", () => {
        more = more || window.__x.on("key-images-changed", () => said.push("late"));
      });
      window.__x.on("key-images-changed", () => said.push("early"));
      DV.studyStore.getMeasurementStore().add({ type: "arrow", space: "image", studyUid: image.study, seriesUid: image.series, sopUid: image.sop, frameIndex: 0, frameCount: 1, points: [[1, 1], [5, 5]], text: "here" });
      DV.KeyImages.setItems([{ study: image.study, series: image.series, sop: image.sop }]);
      await window.__quiet();
      return said;
    });
    expect(names).toContain("early");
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
    await drag(page);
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
    // Looked at in every turn from here on.
    await page.evaluate(() => {
      window.__states = ["replaced"];
      window.__looks = setInterval(() => {
        const [{ state: is }] = window.__x.annotations.list();
        if (window.__states.at(-1) !== is) window.__states.push(is);
      }, 0);
      return window.__s.arrive(window.__s.other.sop);
    });
    await expect.poll(async () => (await list(page))[0].statistics.mean).toBeGreaterThan(statistics.mean + 30);
    const states = await page.evaluate(() => (clearInterval(window.__looks), window.__states));
    const all = await told(page, "annotations-changed");
    for (const [{ state: is, statistics: now }] of all) {
      if (is === "ready" && now.state === "ready") expect(now.mean).toBeGreaterThan(statistics.mean + 30);
    }
    expect(states).toEqual(["replaced", "waiting", "ready"]);
    expect(all.map(([{ state: is }]) => is)).not.toContain("withdrawn");
  });

  test("measurements as content for the host's own report", async ({ page }) => {
    await measured(page);
    const [{ id, sop, trackingUid }] = await list(page);
    const made = await page.evaluate(() => window.__x.annotations.toDicom());
    expect(made).toMatchObject({ included: [id], skipped: [], images: [{ sop }] });
    expect(made.groups).toHaveLength(1);
    expect(JSON.stringify(made.groups)).toContain(trackingUid);
    expect(await page.evaluate(() => window.__x.annotations.toDicom({ ids: ["no"] }))).toMatchObject({ groups: [], skipped: [{ id: "no", reason: "not-here" }] });
  });

  test("on an image with another pixel spacing the reader's own measurement is of that one, another reader's isn't", async ({ page }) => {
    await measured(page);
    const [{ sop, values }] = await list(page);
    await page.evaluate(async (uid) => {
      const s = window.__s;
      const store = globalThis.DV.studyStore.getMeasurementStore();
      const { id, ...own } = store.list()[0];
      store.add({ ...own, readOnly: true, owner: "SYNTHETIC" });
      const old = s.made.objects.find((o) => o.sop === uid);
      const spacing = old.header["00280030"].Value.map((v) => String(2 * Number(v)));
      const other = s.variant(old, { "00280030": { vr: "DS", Value: spacing } });
      s.study.replace(other);
      await s.arrive(uid);
    }, sop);
    await expect.poll(async () => (await list(page)).map((m) => m.state)).toEqual(["ready", "replaced"]);
    const [own, others] = await list(page);
    expect(own.values[0].value).toBeCloseTo(4 * values[0].value, 3);
    expect(others.values).toEqual([]);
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
    const [{ statistics: { mean }, value }] = await list(page);
    // The number that the screen shows: on the image and in the lists.
    const text = `mean ${mean >= 100 ? mean.toFixed(0) : mean.toFixed(2)} SUVbw`;
    expect(value).toContain(text);
    await expect(page.locator("#viewer .viewport-pane").first()).toContainText(text.replace("mean", "Mean"));
    await page.locator("#viewer #sidebar-tab-findings").click();
    await expect(page.locator("#viewer #findings-measurements")).toContainText(text);
    // The reader is in another pane.
    await page.evaluate(() => {
      const { viewportGrid } = globalThis.DV;
      viewportGrid.setLayout("1x2");
      viewportGrid.setActiveIndex(1);
      window.__listen("annotations-changed");
    });
    await told(page, "annotations-changed");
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
    expect((await told(page, "annotations-changed")).at(-1)[0].statistics.mean, "and it is told of it").toBe(2 * mean);
    const doubled = `${2 * mean >= 100 ? (2 * mean).toFixed(0) : (2 * mean).toFixed(2)} SUVbw`;
    await expect(page.locator("#viewer .viewport-pane").first()).toContainText(`Mean ${doubled}`);
    await expect(page.locator("#viewer #findings-measurements")).toContainText(`mean ${doubled}`);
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

  test("the page itself keeps a view and opens it again, on the session that mount() returns", async ({ page }) => {
    await openStorage(page);
    const answer = await page.evaluate(async () => {
      const { view, close } = window.__s.session;
      const kept = view.state();
      const { DV } = globalThis;
      DV.viewportGrid.activeController.updateWindowLevel(5, 10);
      const missing = [];
      const shown = await view.open({ view: kept.view }, { onMissing: (parts) => missing.push(...parts) });
      const again = view.state();
      const picture = await view.capture();
      const nothing = await view.open({ series: "2.25.404" });
      let refused = null;
      await view.open({ series: kept.series }, { onMissing: 1 }).catch((error) => (refused = error.name));
      await close.call(window.__s.session);
      return { kept, again, shown, missing, picture: !!picture, nothing, refused, after: [view.state(), await view.open({ series: kept.series }), await view.capture()] };
    });
    expect(answer.kept.series).toBeTruthy();
    expect(answer.again.view.view.window).toEqual(answer.kept.view.view.window);
    expect(answer).toMatchObject({ shown: true, missing: [], picture: true, nothing: false, refused: "TypeError", after: [null, false, null] });
  });

  test("a session that was closed has no view of the one that is open now", async ({ page }) => {
    await openStorage(page);
    const answer = await page.evaluate(async () => {
      const old = window.__s.session;
      const { series } = old.view.state();
      await old.close();
      await window.__s.open({});
      return { now: window.__s.session.view.state().series === series, old: [old.view.state(), await old.view.open({ series }), await old.view.capture()] };
    });
    expect(answer).toEqual({ now: true, old: [null, false, null] });
  });

  test("that a study is open, the first one and the next, by the one subscription that stays", async ({ page }) => {
    await storagePage(page);
    await page.evaluate(asExtension);
    const all = await page.evaluate(async () => {
      const s = window.__s;
      const { syntheticStudy, summaryOf } = s.synthetic;
      const made = syntheticStudy(2);
      const study = s.storage.study(made.studyUid);
      study.list(made.objects, { listing: "complete", summary: summaryOf(made.studyUid, made.objects) });
      for (const { sop } of made.objects) await study.arrive(sop);
      const opened = [];
      window.__ext.push({
        id: "host.y",
        activate: ({ session }) => {
          session.panels.add({ id: "p", title: "P", side: "left", mount: () => opened.push("mounted"), unmount: () => opened.push("unmounted") });
          session.on("study-opened", ({ studyUid }) => {
            opened.push([studyUid, session.view.state().study]);
            session.on("annotations-changed", () => opened.push("annotations"));
          });
        },
      });
      await s.open({ extensions: window.__ext });
      await window.__quiet();
      await s.session.openStudy(made.studyUid);
      await window.__quiet();
      const mark = (studyUid, seriesUid, sopUid) => globalThis.DV.studyStore.getMeasurementStore().add({ type: "arrow", space: "image", studyUid, seriesUid, sopUid, frameIndex: 0, frameCount: 1, points: [[1, 1], [5, 5]], text: "x" });
      mark(made.studyUid, made.single.series, made.single.sop);
      await window.__quiet();
      return { opened, first: s.made.studyUid, next: made.studyUid };
    });
    const { opened, first, next } = all;
    expect(opened).toEqual(["mounted", [first, first], "unmounted", "mounted", [next, next], "annotations"]);
  });

  test("who begins to listen between two studies is told of what changes in the next one, and not that it was opened", async ({ page }) => {
    await openStorage(page);
    const said = await page.evaluate(async () => {
      const s = window.__s;
      const { syntheticStudy, summaryOf } = s.synthetic;
      const made = syntheticStudy(2);
      const study = s.storage.study(made.studyUid);
      study.list(made.objects, { listing: "complete", summary: summaryOf(made.studyUid, made.objects) });
      for (const { sop } of made.objects) await study.arrive(sop);
      const opening = s.session.openStudy(made.studyUid);
      while (window.__x.view.state()) await new Promise((resolve) => setTimeout(resolve, 0));
      window.__listen("annotations-changed");
      await opening;
      globalThis.DV.viewerExtensions.studyReread();
      await window.__quiet();
      return window.__told.splice(0).length;
    });
    expect(said).toBe(0);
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
