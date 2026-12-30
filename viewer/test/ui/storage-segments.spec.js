// Segmentations and parametric maps of a study in a host's own storage (docs/viewer-host-contract.md section 3): what is stored is shown when the
// study is opened, and what a reader drew and saved through the host's sink is there the next time.
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { load, settle } = require("./segment-helpers");

const pane = (page) => page.locator("#viewer .viewport-pane").first();

// The CT of test/segmentation-fixtures.mjs with `more` in the storage, whole, and a sink that puts what it is given into it. window.__s.begin() opens it.
async function store(page, more) {
  const S = await load();
  const K = await import(path.join(__dirname, "../storage-kit.mjs"));
  const objects = [...S.sourceImages(K.wasm, "ct").map((f) => f.bytes), ...more(S, K)].map(K.objectOf);
  await storagePage(page, { list: false });
  await page.evaluate(async (given) => {
    const s = window.__s;
    const studyUid = given[0].study;
    const study = s.storage.study(studyUid);
    const all = given.map((o) => ({ ...o, bytes: Uint8Array.from(atob(o.bytes), (c) => c.charCodeAt(0)) }));
    study.list(all, { listing: "complete", summary: s.synthetic.summaryOf(studyUid, all) });
    for (const { sop } of all) await study.arrive(sop);
    s.sent = [];
    const sink = {
      kind: "test", capabilities: new Set(["gsps", "seg", "pm"]),
      store: async (sent) => {
        for (const { bytes, dataset, sopInstanceUid: sop, seriesUid: series, kind } of sent) {
          study.list([{ sop, series, study: studyUid, sopClass: dataset["00080016"].Value[0], transferSyntax: "1.2.840.10008.1.2.1", header: dataset, bytes: bytes.slice(), size: bytes.length, frames: 1 }], {});
          await study.arrive(sop);
          s.sent.push(kind);
        }
        return { stored: sent.map((o) => o.sopInstanceUid), queued: [], failed: [] };
      },
    };
    s.begin = (more = {}) => s.open({ studyUid, sink, stores: { identity: { current: () => ({ name: "Ana" }) } }, ...more });
    await s.begin();
  }, objects.map((o) => ({ ...o, bytes: Buffer.from(o.bytes).toString("base64") })));
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

// Every segmentation once it is read whole: [{own, problem, segments: {name: its pixels, by image}}]
const segments = (page) => page.evaluate(async () => {
  for (const record of DV.segmentations.records(DV.getStudyUid())) await DV.segmentations.whole(record);
  const api = DV.viewerExtensions.segmentations;
  const out = [];
  for (const one of api.list()) {
    const of = {};
    for (const s of one.segments) {
      const { planes } = await api.mask({ segmentation: one.id, segment: s.uid });
      of[s.name] = Object.fromEntries(planes.map((p) => [p.on.sop, [...p.data].flatMap((v, i) => (v ? [i] : [])).join()]));
    }
    out.push({ own: !!DV.segmentations.record(one.id).isOwn, segments: of });
  }
  return out;
});

test("a stored segmentation is shown", async ({ page }) => {
  await store(page, (S) => [S.segFile("binary")]);
  await expect.poll(async () => (await segments(page)).map((s) => Object.keys(s.segments).length)).toEqual([2]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect(page.locator("#viewer")).toContainText("Liver");
  await page.evaluate(() => { for (const { id } of window.__s.session.segmentations.list()) window.__s.session.segmentations.setVisible({ segmentation: id }, true); }); // it starts off
  // Something of it is drawn over the image: a pane on slice 2 has both segments.
  await page.evaluate(() => {
    const { studyEntry: entry, selectedSeries: series } = DV.viewportGrid.activeController;
    DV.segmentations._showImage(DV.viewportGrid.activeController, { entry, seriesIndex: entry.seriesList.indexOf(series), series, instance: DV.getSeriesImageInstances(series)[1], frame: 0 });
  });
  await expect.poll(() => page.evaluate(() => {
    const { canvas } = DV.viewportGrid.activeController.segmentationLayer;
    if (!canvas || !canvas.width || canvas.style.display === "none") return 0;
    return canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.filter((v, i) => i % 4 === 3 && v > 0).length;
  })).toBeGreaterThan(300);
  await expect(page.locator("#viewer")).not.toContainText("can't show");
});

test("a stored parametric map is shown", async ({ page }) => {
  await store(page, (S, K) => [K.F.repoFile("pm/integer.dcm")]);
  await expect.poll(() => page.evaluate(() => window.__s.session.parametricMaps.list().length)).toBe(1);
  await page.evaluate(() => {
    const [map] = window.__s.session.parametricMaps.list();
    window.__s.session.parametricMaps.setVisible(map.id, true);
    return window.__s.session.parametricMaps.goTo(map.id);
  });
  await page.waitForFunction(() => {
    const { maps } = DV.viewportGrid.activeController.segmentationLayer;
    return maps.parts.length > 0 && maps.parts.every((p) => p.maps.length > 0 && p.maps.every((m) => m.tiles.length > 0));
  });
  await expect(page.locator("#viewer")).not.toContainText("can't show");
});

test("a segment that was drawn and saved is there when the study is opened again", async ({ page }) => {
  await store(page, () => []);
  await page.keyboard.press("b");
  const box = await pane(page).locator(".viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2 - 40, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  await settle(page);
  const [drawn] = await segments(page);
  expect(Object.values(drawn.segments["Segment 1"]).join().length).toBeGreaterThan(0);
  await page.locator("#dv-btn-save").click();
  await expect.poll(() => page.evaluate(() => window.__s.sent)).toEqual(["seg"]);
  await expect(page.locator("#dv-save-badge")).toHaveText("");

  expect(await page.evaluate(() => window.__s.session.close())).toBe(true);
  await page.evaluate(() => window.__s.begin());
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await expect.poll(() => segments(page)).toEqual([{ own: false, segments: drawn.segments }]);
});

// What is over the images: the icon in the pane and on the thumbnail, and how many pixels are painted.
const icons = (page) => ({
  pane: pane(page).locator('.hud-objects [data-object-kind="segmentation"]'),
  thumb: page.locator('#viewer .thumb-objects [data-object-kind="segmentation"]').first(),
});
const painted = (page) => page.evaluate(() => {
  const { canvas } = DV.viewportGrid.activeController.segmentationLayer;
  if (!canvas || !canvas.width || canvas.style.display === "none") return 0;
  return canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.filter((v, i) => i % 4 === 3 && v > 0).length;
});
const toImage = (page, n) => page.evaluate((n) => {
  const { studyEntry: entry, selectedSeries: series } = DV.viewportGrid.activeController;
  return DV.segmentations._showImage(DV.viewportGrid.activeController, { entry, seriesIndex: entry.seriesList.indexOf(series), series, instance: DV.getSeriesImageInstances(series)[n], frame: 0 });
}, n);

test("a stored segmentation starts off: its image and thumbnail say that it is there, and the menu turns it on", async ({ page }) => {
  await store(page, (S) => [S.segFile("binary")]);
  await toImage(page, 1);
  await expect(icons(page).pane).toBeVisible();
  await expect(icons(page).pane).not.toHaveClass(/is-on/);
  await expect(icons(page).thumb).toBeVisible();
  expect(await painted(page)).toBe(0);
  const row = page.locator(".vp-ctx-menu [role=menuitemcheckbox]");
  await pane(page).locator(".hud-objects").click();
  await expect(row).toHaveAttribute("aria-checked", "false");
  await row.click();
  await expect.poll(() => painted(page)).toBeGreaterThan(300);
  await expect(icons(page).pane).toHaveClass(/is-on/);
  await expect(icons(page).thumb).toHaveClass(/is-on/);
  await pane(page).locator(".hud-objects").click();
  await expect(row).toHaveAttribute("aria-checked", "true");
  await row.click();
  await expect.poll(() => painted(page)).toBe(0);
  await expect(icons(page).pane).not.toHaveClass(/is-on/);
});

test("segmentations are on from the start where the host says so", async ({ page }) => {
  await store(page, (S) => [S.segFile("binary")]);
  await page.evaluate(() => window.__s.session.close());
  await page.evaluate(() => window.__s.begin({ config: { segmentation: { shown: true } } }));
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await toImage(page, 1);
  await expect.poll(() => painted(page)).toBeGreaterThan(300);
  await expect(icons(page).pane).toHaveClass(/is-on/);
});

test("the host reads which objects are shown and turns them on and off, and a kept view has the segmentations", async ({ page }) => {
  await store(page, (S) => [S.segFile("binary")]);
  await toImage(page, 1);
  const got = await page.evaluate(async () => {
    const { session } = window.__s;
    // A new listener is first told what there is now: what comes after that is the news.
    const until = (what, isIt) => new Promise((resolve) => { const off = session.on(what, (detail) => { if (isIt(detail)) queueMicrotask(() => { off(); resolve(true); }); }); });
    const [before] = session.objects.list();
    const off = session.view.state();
    const heard = [];
    const told = [until("objects-changed", ({ objects }) => heard.push(objects[0].shown) && objects[0].shown), until("view-changed", (place) => place.view.segmentations.includes(before.sop))];
    await new Promise((resolve) => setTimeout(resolve, 50));
    const done = await session.objects.setShown(before.sop, true);
    await Promise.all(told);
    const on = session.view.state();
    const [after] = session.objects.list();
    const reopened = [];
    for (const view of [off, on]) {
      await session.view.open(view);
      reopened.push(session.objects.list()[0].shown);
    }
    const hidden = await session.objects.setShown(before.sop, false);
    const older = { ...on.view };
    delete older.segmentations; // as one from before is: they are left as they are
    await session.view.open({ ...on, view: older });
    return { before, after, heard, kept: [off.view.segmentations, on.view.segmentations], done, reopened, hidden, last: session.objects.list()[0].shown, unknown: await session.objects.setShown("1.2.3", true) };
  });
  expect(got.before).toMatchObject({ kind: "segmentation", shown: false, canShow: true, reason: "" });
  expect(got.after).toEqual({ ...got.before, shown: true, name: got.after.name });
  expect(got.heard).toEqual([false, true]);
  expect(got.kept).toEqual([[], [got.before.sop]]);
  expect(got).toMatchObject({ done: true, reopened: [false, true], hidden: true, last: false, unknown: false });
});

test("a segmentation that can't be read says so at the image, on the thumbnail and to the host, and isn't restored; a closed session has no objects", async ({ page }) => {
  await store(page, (S) => [S.segFile("binary")]);
  await page.evaluate(() => window.__s.session.close());
  await page.evaluate(async () => {
    await window.__s.begin();
    const { source } = DV.segmentations;
    const ask = source.wsRequest.bind(source);
    source.wsRequest = (what, ...rest) => (what === "studies.segmentation" ? Promise.reject(new Error("it is torn")) : ask(what, ...rest));
    DV.segmentations.replaced(new Set(DV.segmentations.all().map((r) => r.sop))); // its header may have been read already
  });
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  const got = await page.evaluate(async () => {
    const { session } = window.__s;
    const [{ sop }] = session.objects.list();
    const place = session.view.state();
    let missing = [];
    await session.view.open({ ...place, view: { ...place.view, segmentations: [sop] } }, { onMissing: (parts) => { missing = parts; } });
    return { missing, said: session.objects.list()[0], on: await session.objects.setShown(sop, true) };
  });
  expect(got).toMatchObject({ missing: ["segmentations"], on: false, said: { shown: false, canShow: false, reason: expect.stringContaining("it is torn") } });
  await toImage(page, 1);
  await expect(pane(page).locator(".hud-objects .is-warning")).toBeVisible();
  await expect(icons(page).thumb).not.toHaveClass(/is-on/);
  await expect(page.locator("#viewer .thumb-objects .is-warning").first()).toBeVisible();
  const closed = await page.evaluate(async () => {
    const { session } = window.__s;
    const [{ sop }] = session.objects.list();
    await session.close();
    await window.__s.begin();
    return [session.objects.list(), await session.objects.setShown(sop, true)];
  });
  expect(closed).toEqual([[], false]);
});
