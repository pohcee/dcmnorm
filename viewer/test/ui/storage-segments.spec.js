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
    s.begin = () => s.open({ studyUid, sink, stores: { identity: { current: () => ({ name: "Ana" }) } } });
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
