// Which images a segment is on: those of a 4D scan, whose moments lie at one place, those between the slices that a file has something on, and regions of
// another frame of reference (src/viewer/segmentation-model.js planeFor, segmentation-store.js).
const { test, expect } = require("./fixtures");
const { addBall, c, masks, openBall, read, settle, view } = require("./segment-helpers");

test.beforeEach(() => test.slow());

// The segment's pixels as they are drawn over each image of the series: {"<number of the image>": ["x/y", ...]}.
const shown = (page) => page.evaluate(() => {
  const store = DV.segmentations;
  const entry = DV.studyStore.getEntry(DV.getStudyUid());
  const out = {};
  for (const series of entry.seriesList) {
    for (const inst of DV.getSeriesImageInstances(series)) {
      const image = DV.segmentationImageOf(inst.sopInstanceUID, 0, DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID));
      for (const { record, plane } of store.shownFor(entry.studyInstanceUID, image)) {
        const mask = record.model.maskOf(record.model.segments[0].slot, plane);
        if (mask) out[inst.sopInstanceUID.split(".").pop()] = [...mask].flatMap((v, i) => (v ? [`${i % image.columns}/${Math.floor(i / image.columns)}`] : []));
      }
    }
  }
  return out;
});
const wantedOf = (S, moments = [0, 1], slices = [14, 15, 16]) => Object.fromEntries(moments.flatMap((moment) => slices.map((k) => [
  String(k + 1 + moment * S.BALL.z.length),
  Array.from({ length: S.BALL.rows * S.BALL.columns }, (_, i) => [i % S.BALL.columns, Math.floor(i / S.BALL.columns)]).filter(([x, y]) => S.inMoment(moment, k, x, y, slices)).map((p) => p.join("/")),
])));

// Where the pane's canvas is red, as a part of its width: {n, from, to}.
async function red(page) {
  await settle(page);
  return page.evaluate(() => {
    const from = DV.viewportGrid.activeController.mprController.gpuRenderer.canvas;
    const canvas = Object.assign(document.createElement("canvas"), { width: from.width, height: from.height });
    const ctx = canvas.getContext("2d");
    ctx.drawImage(from, 0, 0);
    const { data } = ctx.getImageData(0, 0, from.width, from.height);
    const at = [];
    for (let i = 0; i < data.length; i += 4) if (data[i] > 250 && data[i + 1] < 5 && data[i + 2] < 5) at.push((i / 4) % from.width);
    return at.length;
  });
}

for (const type of ["binary", "labelmap"]) {
  test(`a 4D scan, ${type}: each moment has its own mask, in MPR is that of the images it is made of, and a copy keeps them apart`, async ({ page }, testInfo) => {
    const S = await openBall(page, testInfo, { moments: { type } });
    await read(page);
    expect(await shown(page)).toEqual(wantedOf(S));
    await page.getByRole("tab", { name: "Segments" }).click();
    const list = page.locator("#segments-list");
    await list.locator("summary").click();
    await expect(list).toContainText("It has several images at one place, as a 4D scan does.");
    if (type === "labelmap") await expect(list).toContainText("Pixels with values that it describes no segment for aren't shown: 5");
    await expect(list.locator(".seg-row, li").first()).not.toContainText(/m[lL]/);
    // In MPR: 20 pixels of 1.25 mm wide, of the first moment, and not the 15 of the second beside them.
    await page.evaluate(() => DV.segmentations.setStyle({ mode: "fill", opacity: 1 }));
    await view(page, "axial");
    await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), S.ballPoint(15, 40, 30));
    await expect.poll(() => red(page)).toBeGreaterThan(500);
    const both = await red(page);
    const only = await page.evaluate(() => {
      const items = DV.segmentsForVolume(DV.viewportGrid.activeController).items;
      return items.map(({ model, without }) => [...without].map((plane) => Number(model.grid.planes[plane].sources[0].sop.split(".").pop())));
    });
    expect(only).toEqual([[45, 46, 47]]);
    await page.evaluate(() => (DV.segmentations.outsideVolume = () => null));
    await c(page, (c) => c.mprController._drawGpuPlane());
    expect(both / (await red(page))).toBeCloseTo(20 / 35, 1);
    await page.reload();
    await openBall(page, testInfo, { moments: { type } });
    await read(page);
    await page.getByRole("tab", { name: "Segments" }).click();
    await page.getByRole("button", { name: "Edit a copy" }).click();
    await expect.poll(() => page.evaluate(() => DV.segmentations.all().filter((r) => r.isOwn).length)).toBe(1);
    await page.evaluate(() => DV.segmentations.all().filter((r) => !r.isOwn).forEach((r) => DV.segmentations.setVisible({ segmentation: r.id }, false)));
    expect(await shown(page)).toEqual(wantedOf(S));
  });
}

test("a segment on the second moment alone isn't on the first one's images", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { moments: { moments: [1] } });
  await read(page);
  expect(await shown(page)).toEqual(wantedOf(S, [1]));
});

test("images between the slices that a file has something on have nothing, whatever the file leaves out", async ({ page }, testInfo) => {
  // Two slices of thirty are in it, five others lie between them, and it doesn't always say how thick or how far apart slices are.
  const slices = [10, 16];
  for (const thickness of [undefined, 2]) {
    const S = await openBall(page, testInfo, { moments: { moments: [0], thickness, slices }, twice: false });
    await read(page);
    expect(await shown(page)).toEqual(wantedOf(S, [0], slices));
  }
});

test("regions in another frame of reference than the images aren't drawn, and the tab says how many", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { structures: { more: { rois: [
    { number: 1, label: "Ball", color: "#ff0000" }, { number: 4, label: "Ring", color: "#0000ff", frameOfReferenceUid: "1.2.826.0.1.3680043.10.1561.90.99" }, { number: 7, label: "Marks", color: "#00ff00" },
  ] } } });
  await read(page);
  expect(S.structures.lines.some((l) => l.number === 4)).toBe(true);
  await page.getByRole("tab", { name: "Segments" }).click();
  await expect(page.locator("#segments-list")).toContainText("1 region is in another frame of reference than the images and isn't shown");
  await expect(page.locator("#segments-list")).not.toContainText("Ring");
});

test("a mask that code adds to a segmentation goes by that one's overlap, not by the active one's", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  const { id } = await addBall(page, S, { parts: true });
  const one = await masks(page);
  const added = await page.evaluate(async ([first, series, rows, columns]) => {
    const api = DV.viewerExtensions.segmentations;
    const data = new Uint8Array(rows * columns).fill(1);
    const mask = { size: [rows, columns], planes: [{ on: { sop: `${series}.16`, frame: 0 }, encoding: "bytes", data }] };
    const label = (name) => ({ label: { id: name, name, color: "#00ff00" }, source: { kind: "manual" } });
    // Another one, whose segments overlap, is the active one.
    const other = await api.create({ on: { series }, title: "Other" });
    await api.add(other, label("A"), mask);
    const record = DV.segmentations.record(other);
    record.hadOverlap = true;
    DV.segmentationEditor.setActive({ segmentation: other, segment: record.model.segments[0].uid });
    await api.add(first, label("All"), mask);
    const { model } = DV.segmentations.record(first);
    return model.hasOverlap;
  }, [id, S.BALL.series, S.BALL.rows, S.BALL.columns]);
  expect(Object.keys(one)).toHaveLength(2);
  expect(added).toBe(false);
});
