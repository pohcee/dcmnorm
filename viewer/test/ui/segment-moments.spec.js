// Which images a segment is on: those of a 4D scan, whose moments lie at one place, those between the slices that a file has something on, and regions of
// another frame of reference (src/viewer/segmentation-model.js planeFor, segmentation-store.js).
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { PET, addBall, c, masks, openBall, pane, read, settle, view } = require("./segment-helpers");

const loadWasm = async () => (await import(path.join(__dirname, "../fixtures.mjs"))).loadWasm();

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
        const { columns } = record.model.grid.planes[plane];
        if (mask) out[inst.sopInstanceUID.split(".").pop()] = [...mask].flatMap((v, i) => (v ? [`${i % columns}/${Math.floor(i / columns)}`] : []));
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
    // Of a volume that has the images of the second moment (time-browse.js volumeSlices) it is the others that it doesn't have.
    const second = await c(page, (c) => {
      const [record] = DV.segmentations.all();
      const numberOf = (sop) => Number(sop.split(".").pop());
      const shown = DV.getSeriesImageInstances(c.selectedSeries).map(({ sopInstanceUID: sop }) => ({ sop, frame: 0 })).filter(({ sop }) => numberOf(sop) >= 45);
      const without = DV.segmentations.outsideVolume(record, c.studyEntry, c.selectedSeries, shown);
      const has = record.model.grid.planes.map((p) => numberOf(p.sources[0].sop)).filter((n, plane) => !without.has(plane));
      DV.segmentations.outsideVolume(record, c.studyEntry, c.selectedSeries);
      return has;
    });
    expect(second).toEqual([45, 46, 47]);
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

test("what is drawn on a copy of a 4D scan's segments stays on the moment that it is drawn on", async ({ page }, testInfo) => {
  // With pixels that aren't those of the images the copy keeps the planes of the file, with their places.
  await openBall(page, testInfo, { moments: { coarse: 2 } });
  await read(page);
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.getByRole("button", { name: "Edit a copy" }).click();
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().filter((r) => r.isOwn).length)).toBe(1);
  await page.evaluate(() => DV.segmentations.all().filter((r) => !r.isOwn).forEach((r) => DV.segmentations.setVisible({ segmentation: r.id }, false)));
  await page.evaluate(() => {
    const record = DV.segmentations.all().find((r) => r.isOwn);
    DV.segmentationEditor.setActive({ segmentation: record.id, segment: record.model.segments[0].uid });
  });
  // A ball in the middle of the pane, on the image that it shows: large enough for the slices beside it.
  const box = await pane(page).boundingBox();
  const ball = () => c(page, (c, [clientX, clientY]) => {
    const middle = c.measureOverlay._local({ clientX, clientY });
    const ctx = c.segmentTool._context(middle);
    const e = DV.segmentationEditor;
    const at = c.segmentTool._on(ctx);
    const p = c.segmentTool._point(ctx, middle);
    const stroke = e.beginStroke(at, {});
    if (!stroke) return { why: e.whyNot(at, {}) };
    stroke.line(p, p, { radius: 6, ball: true });
    stroke.end();
    return { on: at.image.sop.split(".").pop() };
  }, [box.x + box.width / 2, box.y + box.height / 2]);
  const before = await shown(page);
  // Slice 15 of the first moment: those beside it have the segment too, and so has the second moment at its place.
  await c(page, (c) => {
    const isThere = () => c.getSelectedImageInstance().sopInstanceUID.endsWith(".16");
    while (!isThere() && c.stepImageSelection(1));
    while (!isThere() && c.stepImageSelection(-1));
  });
  await settle(page);
  const { on } = await ball();
  expect(on).toBe("16");
  const after = await shown(page);
  // The rectangle of the moment is there already: the ball adds to it, and takes nothing away.
  expect(after[on].length).toBeGreaterThan(before[on].length);
  expect(after[on]).toEqual(expect.arrayContaining(before[on]));
  expect({ ...after, [on]: null }).toEqual({ ...before, [on]: null });
  // Shapes go through the slices of a volume, and these are of two.
  const failed = await page.evaluate(async () => {
    const e = DV.segmentationEditor;
    await e.clean("smooth");
    return e.fillBetween().then(() => "", (error) => error.code);
  });
  expect(failed).toBe("DV_SEG_GRID");
  const smooth = await shown(page);
  for (const [image, pixels] of Object.entries(smooth)) {
    // A smoothed rectangle stays in its place, and nothing of the other moment comes to it.
    for (const pixel of pixels) expect(before[image] && before[image].includes(pixel) || image === on, `${image}: ${pixel}`).toBe(true);
  }
  await page.evaluate(() => DV.viewportGrid.activeController.setViewerToolMode("segment-brush"));
  await expect(page.locator('[data-seg-encoding] option[value="rtstruct"]')).toHaveAttribute("disabled", "");
  await page.locator("#btn-tool-segment-toggle").click();
  await expect(page.locator('[data-segment-act="between"]')).toBeDisabled();
  await expect(page.locator('[data-segment-set="ball"]')).toBeDisabled();
  await view(page, "coronal");
  expect((await ball()).why).toBe("These images are not slices of one volume");
  expect(await shown(page)).toEqual(smooth);
});

test("in MPR nothing is drawn on a series of several moments", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { moments: {} });
  await view(page, "coronal");
  const box = await pane(page).boundingBox();
  const drawn = await c(page, async (c, [clientX, clientY]) => {
    const middle = c.measureOverlay._local({ clientX, clientY });
    const ctx = c.segmentTool._context(middle);
    const e = DV.segmentationEditor;
    const p = c.segmentTool._point(ctx, middle);
    const at = c.segmentTool._on(ctx);
    const stroke = e.beginStroke(at, {});
    if (stroke) {
      stroke.line(p, p, { radius: 6, ball: false });
      stroke.end();
    }
    return { isBegun: !!stroke, records: DV.segmentations.all().filter((r) => r.isOwn).length, planes: DV.segmentations.all().filter((r) => r.isOwn).map((r) => [r.model.grid.kind, r.model.layers.map((l) => l.planes.size)]) };
  }, [box.x + box.width / 2, box.y + box.height / 2]);
  expect(drawn).toEqual({ isBegun: false, records: 0, planes: [] });
});

test("in MPR of another series is drawn as ever while a segmentation of a 4D scan is the active one", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { moments: { coarse: 2 }, pet: {} });
  await read(page);
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.getByRole("button", { name: "Edit a copy" }).click();
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().filter((r) => r.isOwn).length)).toBe(1);
  await page.evaluate(async (pet) => {
    const record = DV.segmentations.all().find((r) => r.isOwn);
    DV.segmentationEditor.setActive({ segmentation: record.id, segment: record.model.segments[0].uid });
    const entry = DV.studyStore.getEntry(DV.getStudyUid());
    await DV.viewportGrid.activateSeriesInPane(0, entry.studyInstanceUID, entry.seriesList.findIndex((s) => s.seriesInstanceUID === pet));
  }, PET);
  await expect.poll(() => c(page, (c) => c.selectedSeries.seriesInstanceUID)).toBe(PET);
  await view(page, "coronal");
  const box = await pane(page).boundingBox();
  const drawn = await c(page, (c, [clientX, clientY]) => {
    const middle = c.measureOverlay._local({ clientX, clientY });
    const ctx = c.segmentTool._context(middle);
    const e = DV.segmentationEditor;
    const p = c.segmentTool._point(ctx, middle);
    const at = c.segmentTool._on(ctx);
    const why = e.whyNot(at, {});
    const stroke = e.beginStroke(at, {});
    if (stroke) {
      stroke.line(p, p, { radius: 6, ball: false });
      stroke.end();
    }
    const { record } = e.activeFound;
    return { why, on: record.model.on.series, isDrawn: DV.segmentations.hasPixels(record) };
  }, [box.x + box.width / 2, box.y + box.height / 2]);
  expect(drawn).toEqual({ why: "", on: PET, isDrawn: true });
});

test("frames that don't say which moment they are of are on no image, and a copy with them is no label map", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { moments: { hasLost: true } });
  await read(page);
  expect(await shown(page)).toEqual(wantedOf(S, [0]));
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.getByRole("button", { name: "Edit a copy" }).click();
  await expect.poll(() => page.evaluate(() => DV.segmentations.all().filter((r) => r.isOwn).length)).toBe(1);
  const option = page.locator('[data-seg-encoding] option[value="labelmap"]');
  await expect(option).toHaveAttribute("disabled", "");
  await expect(option).toHaveAttribute("title", /doesn't say which of several images at one place/);
  const refused = await page.evaluate(() => {
    try {
      DV.segmentationEditor.setEncoding(DV.segmentations.all().find((r) => r.isOwn).id, "labelmap");
      return "";
    } catch (error) {
      return error.code;
    }
  });
  expect(refused).toBe("DV_SEG_ENCODING");
});

test("what was said of a file's pixels goes with the file that had them", async ({ page }, testInfo) => {
  await openBall(page, testInfo, { moments: { type: "labelmap" } });
  await read(page);
  const notes = await page.evaluate(() => {
    const store = DV.segmentations;
    const [record] = store.all();
    const own = () => store.notesOf(record).filter((n) => n.startsWith("Pixels with values"));
    const before = own();
    store.replaced(new Set([record.sop]));
    return [before.length, own().length];
  });
  expect(notes).toEqual([1, 0]);
});

test("a segment on the second moment alone isn't on the first one's images", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo, { moments: { moments: [1] } });
  await read(page);
  expect(await shown(page)).toEqual(wantedOf(S, [1]));
});

test("images between the slices that a file has something on have nothing, whatever the file leaves out", async ({ page }, testInfo) => {
  // Two slices of thirty are in it, five others lie between them, and it doesn't always say how thick or how far apart slices are.
  const slices = [10, 16];
  for (const [thickness, hasStep] of [[null, false], [2, false], [null, true], [2, true]]) {
    const options = { moments: [0], thickness, slices, hasStep };
    const S = await openBall(page, testInfo, { moments: options, twice: false });
    // The stack goes along z, and its slices are tilted.
    const apart = (S.BALL.z[slices[1]] - S.BALL.z[slices[0]]) * S.BALL.column[1];
    const seg = (await loadWasm()).readSegmentation(S.ballMoments(await loadWasm(), options)).describe();
    expect([seg.sliceThickness, seg.spacingBetweenSlices]).toEqual([thickness, hasStep ? expect.closeTo(apart, 3) : null]);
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
