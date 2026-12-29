const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { ready, withSink } = require("./studies-page");

// What the host is told of the reader's work without asking for it (docs/viewer-host-contract.md section 8):
// session.on("annotations-changed" | "key-images-changed" | "view-changed"), here of a session without extensions.

const NAMES = ["annotations-changed", "key-images-changed", "view-changed"];

// Puts what each tells in __s.heard as [name, detail]; __quiet() resolves once nothing was told for 300 ms.
const listen = (page) => page.evaluate((names) => {
  const s = window.__s;
  s.heard = [];
  s.offs = names.map((name) => s.session.on(name, (detail) => void s.heard.push([name, detail])));
  window.__quiet = async () => {
    for (let n = -1; n !== s.heard.length; ) {
      n = s.heard.length;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  };
}, NAMES);
const heard = (page) => page.evaluate(async () => {
  await window.__quiet();
  return window.__s.heard.splice(0);
});
const of = (all, name) => all.filter(([what]) => what === name).map(([, detail]) => detail);
const region = (page) => page.evaluate(() => {
  const { DV, DVMeasurements } = globalThis;
  const c = DV.viewportGrid.activeController;
  const image = c.getSelectedImageInstance();
  const metadata = DV.findInstanceMetadataInStudy(c.studyEntry.metadata, image.seriesInstanceUID, image.sopInstanceUID);
  const record = DV.studyStore.getMeasurementStore().add({
    type: "rect", space: "image", studyUid: c.studyEntry.studyInstanceUID, seriesUid: image.seriesInstanceUID, sopUid: image.sopInstanceUID, sopClass: image.sopClassUID,
    frameIndex: 0, frameCount: 1, modality: "CT", points: [[2, 2], [6, 6]], cal: DVMeasurements.resolveCalibration(metadata), stats: null, statsState: null,
  });
  c._renderMeasurements();
  return record.id;
});
const shown = (page) =>
  expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });

async function open(page) {
  await storagePage(page);
  await withSink(page); // without one there are no key images
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open({ sink: s.sink, stores: { identity: s.identity } });
  });
  await shown(page);
  await listen(page);
}

test("first what there is, then each change with all of it: marks, key images and the active pane's view", async ({ page }) => {
  await open(page);
  const uid = await page.evaluate(() => window.__s.made.studyUid);
  const first = await heard(page);
  expect(of(first, "annotations-changed")).toEqual([{ study: uid, annotations: [] }]);
  expect(of(first, "key-images-changed")).toEqual([{ study: uid, keyImages: [] }]);
  const [view] = of(first, "view-changed");
  expect(view).toMatchObject({ study: uid, pane: 0, view: { version: 1 } });
  expect(view.series).toContain(uid);

  const id = await region(page);
  const marked = of(await heard(page), "annotations-changed").at(-1);
  expect(marked.study).toBe(uid);
  const [made] = marked.annotations;
  expect(made).toMatchObject({ id, kind: "region", study: uid, series: view.series, sop: view.sop, state: "ready", statistics: { state: "ready" } });
  expect(made.points).toEqual([[2, 2], [6, 2], [6, 6], [2, 6]]);
  // What is handed out is what is drawn.
  const label = await page.evaluate(() => [...document.querySelector("#viewer").querySelectorAll(".viewport-area svg text, .viewport-area svg tspan")].map((el) => el.textContent).join("\n"));
  const { mean, sd, min, max, unit } = made.statistics.shown;
  for (const text of [made.values[0].shown.text, `Mean ${mean} ${unit}  SD ${sd}`, `Min ${min}  Max ${max}`]) expect(label).toContain(text);

  await page.evaluate((key) => globalThis.DV.studyStore.getMeasurementStore().remove(key), id);
  await page.evaluate((image) => globalThis.DV.KeyImages.setItems([image]), { study: uid, series: view.series, sop: view.sop });
  const after = await heard(page);
  expect(of(after, "annotations-changed").at(-1)).toEqual({ study: uid, annotations: [] });
  expect(of(after, "key-images-changed").at(-1)).toEqual({ study: uid, keyImages: [{ study: uid, series: view.series, sop: view.sop }] });

  await page.evaluate(() => globalThis.DV.viewportGrid.setActiveIndex(1));
  const other = of(await heard(page), "view-changed").at(-1);
  expect(other.pane).toBe(1);
  expect(other.series).not.toBe(view.series);
  await page.evaluate(() => globalThis.DV.viewportGrid.activeController.paintToolbar());
  expect(await heard(page), "nothing is another").toEqual([]);
});

test("each listener has its own copy, one that fails stops none, and one that is ended hears nothing", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/a listener of "view-changed" failed/);
  await open(page);
  await heard(page);
  await page.evaluate(() => {
    const s = window.__s;
    s.session.on("view-changed", (view) => {
      view.series = "mine";
      throw new Error("a mistake");
    });
    s.session.on("view-changed", async () => Promise.reject(new Error("a later mistake")));
    s.session.on("view-changed", (view) => void s.heard.push(["last", view]));
  });
  const late = await heard(page);
  expect(late.map(([name]) => name), "only those that are new").toEqual(["last"]);
  expect(late[0][1].series).not.toBe("mine");
  await page.evaluate(() => window.__s.offs.forEach((off) => off()));
  await page.evaluate(() => globalThis.DV.viewportGrid.setActiveIndex(1));
  expect((await heard(page)).map(([name]) => name)).toEqual(["last"]);
  await expect(page.evaluate(() => window.__s.session.on("view-changed"))).rejects.toThrow(/needs a function/);
});

test("an annotation names the presentation state it is saved in: none while unsaved, another one after the next save", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  await page.evaluate(() => window.__s.start({ sink: window.__s.sink, stores: { identity: window.__s.identity } }));
  await shown(page);
  await listen(page);
  const savedIn = async () => {
    const [{ annotations }] = of(await heard(page), "annotations-changed").slice(-1);
    return annotations.map((a) => a.presentationState);
  };
  // Each save stores the presentation state and the measurement report.
  const save = async (n) => {
    await page.locator("#dv-btn-save").click();
    await expect.poll(() => page.evaluate(() => window.__s.stored.length)).toBe(2 * n);
  };
  const id = await region(page);
  expect(await savedIn()).toEqual([undefined]);
  await save(1);
  const [first] = await savedIn();
  expect(first).toMatch(/^[0-9.]+$/);
  await page.evaluate((one) => globalThis.DV.studyStore.getMeasurementStore().update(one, { points: [[1, 1], [6, 6]] }), id);
  expect(await savedIn(), "changed").toEqual([undefined]);
  await save(2);
  const [second] = await savedIn();
  expect(second).toMatch(/^[0-9.]+$/);
  expect(second).not.toBe(first);
});

test("session.save() stores the open study's work, once however often it is called, and never another study's", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  const save = (given) => page.evaluate((one) => window.__s.session.save(one), given);
  await page.evaluate(() => window.__s.start({ sink: window.__s.sink, stores: { identity: window.__s.identity } }));
  await shown(page);
  const [a, b] = await page.evaluate(() => [window.__s.uids.A, window.__s.uids.B]);
  expect(await page.evaluate(() => window.__s.session.features.includes("save"))).toBe(true);
  const nothing = { saved: true, stored: [], queued: [], failed: [], skipped: [] };
  expect(await save()).toEqual(nothing);
  await region(page);
  expect(await save({ study: b })).toMatchObject({ saved: false, reason: "not-open", cancelled: true });
  expect(await page.evaluate(() => window.__s.stored)).toEqual([]);
  const [one, two] = await page.evaluate(() => Promise.all([window.__s.session.save(), window.__s.session.save()]));
  expect(one).toMatchObject({ saved: true, stored: [expect.any(String), expect.any(String)], failed: [], skipped: [] }); // with the measurement report
  expect(two).toEqual(one);
  expect(await page.evaluate(() => window.__s.stored)).toEqual([a, a]);

  // Asked for in the turn in which the next study is asked for, or of a study that was left: that one isn't saved in its place.
  await region(page);
  const left = await page.evaluate(async (next) => {
    const s = window.__s;
    s.holdStore = new Promise((resolve) => (s.letGo = resolve));
    const saving = s.session.save();
    const going = s.session.openStudy(next, { ask: false });
    await going;
    s.letGo();
    return saving;
  }, b);
  expect(left).toMatchObject({ saved: false, reason: "not-open", cancelled: true });
  await shown(page);
  expect(await save({ study: b })).toEqual(nothing);
  expect(await save({ study: a })).toMatchObject({ saved: false, reason: "not-open" });
  expect((await page.evaluate(() => window.__s.stored)).filter((uid) => uid !== a)).toEqual([]);
  await page.evaluate(() => window.__s.session.close({ ask: false }));
  expect(await save()).toMatchObject({ saved: false, reason: "not-open" });
});

test("session.save() with a sink that only queues: what it queued is in the answer, kept, and not stored twice", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  await page.evaluate(() => {
    const s = window.__s;
    const store = s.sink.store;
    s.sink.store = async (objects) => {
      await store(objects);
      return { stored: [], queued: objects.map((o) => o.sopInstanceUid), failed: [] };
    };
    return s.start({ sink: s.sink, stores: { identity: s.identity } });
  });
  await shown(page);
  await region(page);
  const first = await page.evaluate(() => window.__s.session.save());
  const uid = expect.stringMatching(/^[0-9.]+$/);
  expect(first).toMatchObject({ saved: true, stored: [], queued: [uid, uid], failed: [], skipped: [] }); // with the measurement report
  expect(await page.evaluate(() => window.__s.session.unsaved())).toBe(false);
  expect(await page.evaluate(() => window.__s.session.save())).toEqual({ saved: true, stored: [], queued: [], failed: [], skipped: [] });
  expect(await page.evaluate(() => window.__s.stored.length)).toBe(2);
});

test("session.save() while allow.save is off: \"unavailable\", and the sink is given nothing", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  await page.evaluate(() => window.__s.start({ sink: window.__s.sink, stores: { identity: window.__s.identity }, config: { allow: { save: false } } }));
  await shown(page);
  const save = () => page.evaluate(() => window.__s.session.save());
  expect(await save()).toEqual({ saved: true, stored: [], queued: [], failed: [], skipped: [] });
  await region(page);
  expect(await save()).toMatchObject({ saved: false, reason: "unavailable", message: expect.any(String), stored: [], queued: [], failed: [{ error: expect.any(String) }] });
  expect(await page.evaluate(() => window.__s.stored)).toEqual([]);
});

test("session.save() without a sink: done when there is nothing, else it says that nothing can be saved", async ({ page }) => {
  await ready(page);
  await shown(page);
  const save = () => page.evaluate(() => window.__s.session.save());
  expect(await save()).toMatchObject({ saved: true });
  await region(page);
  expect(await save()).toMatchObject({ saved: false, reason: "unavailable", failed: [{ error: expect.any(String) }] });
});

test("nothing after the session is closed, also of what had just changed", async ({ page }) => {
  await open(page);
  await heard(page);
  await region(page);
  const after = await page.evaluate(async () => {
    const s = window.__s;
    globalThis.DV.viewportGrid.setActiveIndex(1);
    s.heard = [];
    await s.session.close({ ask: false });
    s.session.on("view-changed", (view) => void s.heard.push(["late", view]));
    await window.__quiet();
    return s.heard;
  });
  expect(after).toEqual([]);
});

test("the next study: nothing of the one before from openStudy() on, then what the new one has", async ({ page }) => {
  await ready(page);
  await shown(page);
  await listen(page);
  await region(page);
  await heard(page);
  const [a, b] = await page.evaluate(() => [window.__s.uids.A, window.__s.uids.B]);
  await page.evaluate(async () => {
    const s = window.__s;
    globalThis.DV.viewportGrid.setActiveIndex(1);
    const going = s.session.openStudy(s.uids.B, { ask: false });
    await null;
    await null;
    s.heard = [];
    await going;
  });
  await shown(page);
  const all = await heard(page);
  expect(JSON.stringify(all)).not.toContain(a);
  for (const name of NAMES) expect(of(all, name).length, name).toBeGreaterThan(0);
  expect(of(all, "annotations-changed")).toEqual([{ study: b, annotations: [] }]);
  expect(of(all, "view-changed").at(-1)).toMatchObject({ study: b });
});
