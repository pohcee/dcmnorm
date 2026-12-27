// Parametric maps that code makes (src/extensions/parametric-maps.js): on every kind of image, in as many pixels as the image or fewer, on a slide in tiles;
// shown, read by the pointer's point, saved as a DICOM object and read back with the same values.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { open, load, pane, settle } = require("./segment-helpers");
const { openFiles, openFolder, writeSlideFiles } = require("./write-helpers");

test.beforeEach(({ page }) => page.addInitScript(() => localStorage.setItem("dv-identity-name", "Ana")));

const ATTENTION = { title: "Attention", name: "Attention", unit: null, source: { kind: "automatic", name: "Mapnet", version: "1.4" } };
const unsaved = (page) => page.evaluate(() => DVStudySave.state().dirty.parametricMaps);
const list = (page) => page.evaluate(() => DV.viewerExtensions.parametricMaps.list());
const codeOf = (page, fn, arg) => page.evaluate(async ([source, a]) => {
  try {
    return await new Function("api", "a", `return (${source})(api, a)`)(DV.viewerExtensions.parametricMaps, a);
  } catch (error) {
    return error.code || String(error);
  }
}, [String(fn), arg]);

// A map on all frames of the first series, `of` pixels of the image being one of the map; its values say where they are.
const make = (page, more = {}, of = 1) => page.evaluate(async ([more, of, base]) => {
  const { studyEntry: entry, selectedSeries: series } = DV.viewportGrid.activeController;
  const images = DV.getSeriesImageInstances(series).flatMap((i) => Array.from({ length: DV.getFrameCountForInstance(i) }, (_, frame) => ({ sop: i.sopInstanceUID, frame })));
  const m = DV.findInstanceMetadataInStudy(entry.metadata, null, images[0].sop);
  const [rows, columns] = [Math.ceil(m.Rows / of), Math.ceil(m.Columns / of)];
  const planes = images.map((on, k) => ({ on, data: Float32Array.from({ length: rows * columns }, (_, i) => (i === 0 ? NaN : (i % columns) / 2 + 40 * Math.floor(i / columns) + 5000 * k)) }));
  const id = await DV.viewerExtensions.parametricMaps.create({ ...base, on: { series: series.seriesInstanceUID }, size: [rows, columns], planes, ...more });
  return { id, images, rows, columns, image: { rows: m.Rows, columns: m.Columns } };
}, [more, of, ATTENTION]);
const values = (page, id, points) => codeOf(page, async (api, [id, points]) => {
  const out = [];
  for (const [on, x, y] of points) out.push((await api.valueAt(id, { on, at: [x, y] })).value);
  return out;
}, [id, points]);

async function save(page, testInfo) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#dv-btn-save").click()]);
  const file = testInfo.outputPath("saved.dcm");
  await download.saveAs(file);
  await expect.poll(() => unsaved(page)).toBe(0);
  return file;
}
async function reload(page) {
  await page.evaluate(() => DVStudySave.drafted());
  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
}
const inputs = (testInfo) => fs.readdirSync(testInfo.outputDir).filter((f) => /\.dcm$/.test(f)).map((f) => testInfo.outputPath(f));
const reopen = async (page, testInfo, files = inputs(testInfo)) => {
  await reload(page);
  await openFiles(page, files);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
};
// The one that is read from the file; what a draft still had of it goes when the study has it.
const readBack = async (page) => {
  await page.evaluate(() => DVStudySave.ready());
  await expect.poll(async () => (await list(page)).map((m) => !!m.style && m.source === null), { timeout: 15000 }).toEqual([true]);
};
const ready = (page) => expect.poll(async () => (await list(page)).filter((m) => m.style).length, { timeout: 15000 }).toBe(1);

for (const kind of ["ct", "dx", "us", "color"]) {
  test(`on ${kind}: shown, its values where they were given, saved, and the same when the file is opened`, async ({ page }, testInfo) => {
    await open(page, testInfo, kind, []);
    const { id, images, rows, columns } = await make(page);
    const last = images.length - 1;
    const points = [[images[0], 0.5, 0.5], [images[0], 3.9, 0.1], [images[last], columns - 0.5, rows - 0.5], [images[last >> 1], 7.2, 9.8]];
    const wanted = [null, 1.5, (columns - 1) / 2 + 40 * (rows - 1) + 5000 * last, 3.5 + 360 + 5000 * (last >> 1)];
    expect(await values(page, id, points)).toEqual(wanted);
    await ready(page);
    const [made] = await list(page);
    expect(made).toMatchObject({ id, title: "Attention", visible: true, extension: null, saved: false, source: ATTENTION.source, maps: [{ name: "Attention", unit: { value: "1", scheme: "UCUM", meaning: "no units" }, frames: images.length }] });
    expect(await unsaved(page)).toBe(1);
    await expect(page.locator("#dv-save-badge")).toHaveText("1");
    await page.locator("#sidebar-tab-segments").click();
    await expect(page.locator("[data-map-record]")).toContainText("Made by Mapnet 1.4");
    await expect(page.locator("[data-map-record]")).toContainText("Not saved");
    await expect(page.locator("[data-map-record]")).toContainText("no unit");
    const file = await save(page, testInfo);
    expect((await list(page)).map((m) => [m.id, m.saved]), "the study's copy isn't beside it").toEqual([[id, true]]);

    await reopen(page, testInfo);
    await readBack(page);
    const [read] = await list(page);
    expect(read).toMatchObject({ title: expect.any(String), extension: null, saved: true, source: null, maps: [{ name: "Attention", frames: images.length }] });
    expect(read.id).not.toBe(id);
    expect(await values(page, read.id, points)).toEqual(wanted);
    expect(await codeOf(page, (api, id) => api.remove(id), read.id)).toBe("DV_PM_LOCKED");
    expect(fs.statSync(file).size).toBeGreaterThan(rows * columns * 4 * images.length);
  });
}

for (const kind of ["ct", "us"]) {
  test(`a map of fewer pixels lies over the whole image: ${kind}`, async ({ page }, testInfo) => {
    await open(page, testInfo, kind, []);
    const { id, images, columns, rows, image } = await make(page, {}, 3);
    const [sx, sy] = [image.columns / columns, image.rows / rows];
    const points = [[images[0], 1.4 * sx, 0.6 * sy], [images[0], (columns - 0.5) * sx, (rows - 0.5) * sy], [images[1], 0.5 * sx, 4.5 * sy]];
    const wanted = [0.5, (columns - 1) / 2 + 40 * (rows - 1), 160 + 5000];
    expect(await values(page, id, points)).toEqual(wanted);
    await save(page, testInfo);
    await reopen(page, testInfo);
    await readBack(page);
    expect(await values(page, (await list(page))[0].id, points)).toEqual(wanted);
  });
}

test("how it is shown is changed by code, and what can't be done is refused with nothing changed", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  const first = await make(page, { range: [0, 1000] });
  const second = await make(page, { title: "Other", unit: "ms", quantity: { value: "113063", scheme: "DCM", meaning: "T1" } });
  expect((await list(page)).map((m) => [m.id, m.visible])).toEqual([[first.id, false], [second.id, true]]);
  const change = { colormap: "grayscale", range: [10, 20], opacity: 0.3, below: true, smooth: true };
  await codeOf(page, (api, [id, change]) => api.setStyle(id, change), [first.id, change]);
  expect((await list(page))[0].style).toEqual(change);
  await codeOf(page, (api, id) => api.goTo(id), first.id);
  expect((await list(page)).map((m) => m.visible)).toEqual([true, false]);
  const before = await list(page);
  const base = await page.evaluate(() => ({ series: DV.viewportGrid.activeController.selectedSeries.seriesInstanceUID }));
  const given = { ...ATTENTION, on: base, size: [2, 2], anyAspect: true, planes: [{ on: first.images[0], data: [1, 2, 3, 4] }] };
  for (const [wrong, code] of [
    [{ on: { series: "1.2.3" } }, "DV_PM_GRID"],
    [{ size: [2, 9], anyAspect: false, planes: [{ on: first.images[0], data: Array(18).fill(1) }] }, "DV_PM_GRID"],
    [{ planes: [] }, "DV_PM_GRID"],
    [{ planes: [...given.planes, ...given.planes] }, "DV_PM_GRID"],
    [{ planes: [{ on: { sop: "1.2.3", frame: 0 }, data: [1, 2, 3, 4] }] }, "DV_PM_GRID"],
    [{ planes: [{ ...given.planes[0], tile: { row: 0, column: 0 } }] }, "DV_PM_GRID"],
    [{ planes: [{ on: first.images[0], data: [1, 2, 3] }] }, "DV_PM_VALUES"],
    [{ planes: [{ on: first.images[0], data: ["x", "x", "x", "x"] }] }, "DV_PM_VALUES"],
    [{ isUnitless: true }, "DV_PM_VALUES"],
    [{ name: "" }, "DV_PM_VALUES"],
    [{ source: { kind: "automatic" } }, "DV_PM_VALUES"],
    [{ range: [3, 3] }, "DV_PM_VALUES"],
  ]) {
    const got = await page.evaluate(async ([given, wrong]) => DV.viewerExtensions.parametricMaps.create({ ...given, ...wrong, ...("isUnitless" in wrong ? { unit: undefined } : {}) }).catch((e) => e.code || String(e)), [given, wrong]);
    expect(got, JSON.stringify(wrong)).toBe(code);
  }
  expect(await codeOf(page, (api, id) => api.setStyle(id, { range: [2, 1] }), first.id)).toBe("DV_PM_VALUES");
  for (const map of [4, -1, 0.5, "0", "length", null]) expect(await codeOf(page, (api, [id, map]) => api.setStyle(id, { map }), [first.id, map]), String(map)).toBe("DV_PM_GRID");
  expect(await codeOf(page, (api) => api.remove("1.2.3"))).toBe("DV_PM_GRID");
  expect(await list(page)).toEqual(before);
  // An event tells of another list; what was made goes.
  await page.evaluate(() => {
    window.__told = [];
    DV.viewerExtensions.hear("parametric-maps-changed", ({ parametricMaps }) => window.__told.push(parametricMaps.length));
  });
  await codeOf(page, (api, id) => api.remove(id), second.id);
  await expect.poll(() => page.evaluate(() => window.__told.at(-1))).toBe(1);
  await page.locator("#sidebar-tab-segments").click();
  await page.locator("[data-map-record]").getByRole("button", { name: "Delete" }).click();
  await expect.poll(() => list(page)).toEqual([]);
  expect(await unsaved(page)).toBe(0);
});

test("each frame of a cine has its own values, and never another frame's", async ({ page }, testInfo) => {
  await open(page, testInfo, "us", []);
  const count = await page.evaluate(() => DV.getFrameCountForInstance(DV.viewportGrid.activeController.getSelectedImageInstance()));
  // Every pixel of a frame has the frame's own number.
  const { id } = await page.evaluate(async (base) => {
    const { studyEntry: entry, selectedSeries: series } = DV.viewportGrid.activeController;
    const [image] = DV.getSeriesImageInstances(series);
    const m = DV.findInstanceMetadataInStudy(entry.metadata, null, image.sopInstanceUID);
    const planes = Array.from({ length: DV.getFrameCountForInstance(image) }, (_, frame) => ({ on: { sop: image.sopInstanceUID, frame }, data: new Float32Array(m.Rows * m.Columns).fill(frame + 1) }));
    return { id: await DV.viewerExtensions.parametricMaps.create({ ...base, on: { series: series.seriesInstanceUID }, size: [m.Rows, m.Columns], planes }) };
  }, ATTENTION);
  await ready(page);
  await page.evaluate(([id, count]) => {
    DV.parametricMaps.setStyle(id, { colormap: "grayscale", low: 0, high: count + 1, opacity: 1 });
    const c = DV.viewportGrid.activeController;
    window.__seen = [];
    const layer = c.segmentationLayer;
    const render = layer.render.bind(layer);
    layer.render = (options) => {
      render(options);
      const { canvas } = layer;
      if (!canvas || canvas.style.display === "none") return;
      const [sx, sy] = c.measureOverlay.context().projection.toScreen([10.5, 10.5]);
      const k = canvas.width / canvas.clientWidth;
      const [grey, , , alpha] = canvas.getContext("2d").getImageData(Math.floor(sx * k), Math.floor(sy * k), 1, 1).data;
      window.__seen.push({ drawn: c._drawnKey, frame: c.selectedFrameIndex, value: alpha ? Math.round((grey / 255) * (count + 1)) - 1 : null });
    };
  }, [id, count]);
  await page.evaluate(() => DV.viewportGrid.activeController.startMultiframePlayback());
  await page.waitForTimeout(3000);
  await page.evaluate(() => DV.viewportGrid.activeController.stopMultiframePlayback());
  const seen = await page.evaluate(() => window.__seen);
  for (const { drawn, frame, value } of seen) {
    expect(drawn.endsWith(`${frame}`), `${drawn} ${frame}`).toBe(true);
    expect(value, `frame ${frame}`).toBe(frame);
  }
  expect(new Set(seen.map((s) => s.frame)).size).toBe(count);
});

test("a movie stops when a map that is in it can't be read any more", async ({ page }, testInfo) => {
  await open(page, testInfo, "us", []);
  await make(page);
  await save(page, testInfo);
  await reopen(page, testInfo);
  await readBack(page);
  const [{ title }] = await list(page);
  await page.evaluate(() => {
    // From the second frame of the movie on.
    const maps = DV.parametricMaps;
    const ready = maps.readyFor;
    let n = 0;
    maps.readyFor = function (...args) {
      n += 1;
      if (n === 2) {
        const ask = maps.source.wsRequest.bind(maps.source);
        maps.source = Object.assign(Object.create(maps.source), { wsRequest: async (name, given) => {
          if (name === "studies.parametricMapFrames") throw new Error("the disk is gone");
          return ask(name, given);
        } });
        for (const key of [...maps.held.keys()]) maps._drop(key);
      }
      return ready.apply(this, args);
    };
  });
  const downloads = [];
  page.on("download", (d) => downloads.push(d));
  const button = page.locator("#btn-save-movie");
  await expect.poll(() => button.evaluate((el) => el.style.display)).not.toBe("none");
  if (!(await button.isVisible())) await page.locator("#btn-toolbar-more").click();
  await button.click();
  const dialog = page.locator("#movie-save-modal");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toContainText(`${title} could not be read, so no movie was saved.`);
  expect(downloads).toEqual([]);
});

test("a movie isn't stopped by a map that isn't in it, and a server doesn't make one that has something over it", async ({ page }, testInfo) => {
  await open(page, testInfo, "us", []);
  const { id } = await make(page);
  const other = await make(page, { title: "Elsewhere" });
  await ready(page).catch(() => {});
  const got = await page.evaluate(async ([id, other]) => {
    const maps = DV.parametricMaps;
    maps.setVisible(id, true);
    maps.setVisible(other, true);
    const isOn = maps.isOnImage;
    maps.isOnImage = function (record, ...rest) { return record.id !== other && isOn.call(this, record, ...rest); }; // of another series
    const c = DV.viewportGrid.activeController;
    const asked = [];
    const request = c.source.wsRequest.bind(c.source);
    c.source.wsRequest = (action, payload) => {
      if (action !== "studies.movie") return request(action, payload);
      asked.push(action);
      return Object.assign(Promise.resolve({ dataBytes: new Uint8Array([1]) }), { requestId: "x" });
    };
    const [draws, can] = [c.drawsStoredImageDirectly, c.sourceCan];
    const save = async (isServer) => {
      Object.assign(c, isServer ? { drawsStoredImageDirectly: () => false, sourceCan: () => true } : { drawsStoredImageDirectly: draws, sourceCan: can });
      asked.length = 0;
      DV.setStatusText("");
      DVMovieSave.open(c);
      for (let i = 0; i < 100 && document.querySelector(".movie-save-preview").hidden; i++) await new Promise((r) => setTimeout(r, 50));
      document.querySelector("#movie-save-modal form button[type=submit]").click();
      for (let i = 0; i < 100 && document.getElementById("movie-save-modal"); i++) await new Promise((r) => setTimeout(r, 50));
      return `${document.getElementById("status-text").textContent}${asked.length ? " by the server" : ""}`;
    };
    const out = [];
    out.push(await save(true));
    // Only the one that isn't on it.
    maps.setVisible(id, false);
    out.push(await save(true));
    // That one fails while the movie is made.
    maps.setVisible(id, true);
    const readyFor = maps.readyFor;
    maps.readyFor = async function (...args) {
      const record = maps.record(other);
      if (record.state === "ready") maps._fail(record, new Error("the disk is gone"));
      return readyFor.apply(this, args);
    };
    out.push(await save(false));
    return out;
  }, [id, other.id]);
  expect(got).toEqual(["Movie saved", "Movie saved by the server", "Movie saved"]);
});

test("a server doesn't make the movie of an image with segments over it", async ({ page }, testInfo) => {
  await open(page, testInfo, "us", []);
  expect(await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    const { segmentations: api } = DV.viewerExtensions;
    const id = await api.create({ on: { series: c.selectedSeries.seriesInstanceUID }, title: "A" });
    const asked = [];
    const request = c.source.wsRequest.bind(c.source);
    c.source.wsRequest = (action, payload) => {
      if (action === "studies.movie") asked.push(id);
      return request(action, payload);
    };
    Object.assign(c, { drawsStoredImageDirectly: () => false, sourceCan: () => true });
    DVMovieSave.open(c);
    for (let i = 0; i < 100 && document.querySelector(".movie-save-preview").hidden; i++) await new Promise((r) => setTimeout(r, 50));
    document.querySelector("#movie-save-modal form button[type=submit]").click();
    for (let i = 0; i < 100 && document.getElementById("movie-save-modal"); i++) await new Promise((r) => setTimeout(r, 50));
    return [asked.length, document.getElementById("status-text").textContent];
  })).toEqual([0, "Movie saved"]);
});

test("numbers in anything that is like a list are taken; a map that ends while its range is worked out gets no style", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  const { images } = await make(page);
  const got = await page.evaluate(async ([base, on]) => {
    const api = DV.viewerExtensions.parametricMaps;
    const series = DV.viewportGrid.activeController.selectedSeries.seriesInstanceUID;
    const make = (data) => api.create({ ...base, on: { series }, size: [1, 2], anyAspect: true, planes: [{ on, data }] }).then((id) => api.valueAt(id, { on, at: [1, 1] }), (e) => e.code);
    const like = await make({ 0: 7, 1: 9, length: 2 });
    const wrong = [];
    for (const data of [new BigInt64Array(2), new DataView(new ArrayBuffer(2)), "12", { length: 2 }, null]) wrong.push(await make(data));
    const s = DV.parametricMaps;
    const [record] = s.all();
    const styled = s.styled;
    s.styled = async () => s._fail(record, new Error("the disk is gone"));
    const style = await api.setStyle(record.id, { opacity: 0.2 }).then(() => "set", (e) => e.code);
    s.styled = styled;
    return { like: like.value, wrong, style };
  }, [ATTENTION, images[0]]);
  expect(got).toEqual({ like: 7, wrong: Array(5).fill("DV_PM_VALUES"), style: "DV_PM_VALUES" });
});

test("the reader is told why a map can't be gone to", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  await make(page);
  await page.locator("#sidebar-tab-segments").click();
  await page.evaluate(() => { DV.parametricMaps.goTo = async () => { throw new Error("Not shown: it is of another patient"); }; });
  await page.locator("[data-map-record]").getByRole("button", { name: "Go to" }).click();
  await expect(page.locator("#status-text")).toHaveText("Not shown: it is of another patient");
});

test("another user's held maps: the tab says whose they are, nobody removes them, and Discard lets them go", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  const { id, images } = await make(page);
  await page.locator("#sidebar-tab-segments").click();
  const remove = page.locator("[data-map-record]").getByRole("button", { name: "Delete" });
  await expect(remove).toHaveCount(1);
  await page.evaluate(() => {
    DV.parametricMaps.setHeld("Ana");
    DV.segmentationEditor.setHeld("Ana");
  });
  await expect(remove).toHaveCount(0);
  const notice = page.locator("#maps-list .seg-held");
  await expect(notice).toContainText("These parametric maps are Ana's unsaved work, held on this page: they can't be changed");
  expect(await codeOf(page, (api, id) => api.remove(id), id)).toBe("DV_PM_LOCKED");
  const codes = await page.evaluate(async ([base, on]) => {
    const { parametricMaps, segmentations } = DV.viewerExtensions;
    const series = DV.viewportGrid.activeController.selectedSeries.seriesInstanceUID;
    const map = { ...base, on: { series }, size: [1, 2], anyAspect: true, planes: [{ on, data: [1, 2] }] };
    const code = (p) => p.then(() => "made", (e) => e.code);
    // One whose mask was still being read when the user changed.
    DV.segmentationEditor.setHeld("");
    const id = await segmentations.create({ on: { series }, title: "C" });
    const [{ rows, columns }] = DV.segmentations.record(id).model.grid.planes;
    const thing = { value: "49755003", scheme: "SCT", meaning: "Morphologically Abnormal Structure" };
    const adding = code(segmentations.add(id, { label: { id: "a", name: "A", color: "#ff0000", category: thing, type: thing }, source: { kind: "manual" } }, { size: [rows, columns], planes: [{ on, encoding: "bytes", data: new Uint8Array(rows * columns).fill(1) }] }));
    DV.segmentationEditor.setHeld("Ana");
    const late = [await adding, DV.segmentations.record(id).model.segments.length];
    return [late, await code(parametricMaps.create(map)), await code(parametricMaps.create({ ...map, keep: false })), await code(segmentations.create({ on: { series }, title: "A" })), await code(segmentations.create({ on: { series }, title: "B", keep: false }))];
  }, [ATTENTION, images[0]]);
  expect(codes).toEqual([["DV_SEG_LOCKED", 0], "DV_PM_LOCKED", "made", "DV_SEG_LOCKED", "made"]);
  const asked = [];
  await page.evaluate(() => { window.__discarded = []; DVStudySave.discardHeld = (names) => { window.__discarded.push(names); return true; }; });
  page.once("dialog", (d) => { asked.push(d.message()); void d.accept(); });
  await notice.getByRole("button", { name: "Discard held work" }).click();
  expect(asked[0]).toMatch(/^Discard Ana's unsaved parametric maps\?/);
  expect(await page.evaluate(() => window.__discarded)).toEqual([["parametricMaps"]]);
});

test("an unsaved map is there again after the page was loaded again", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  const { id, images } = await make(page);
  await reopen(page, testInfo);
  await expect.poll(async () => (await list(page)).map((m) => [m.id, m.saved, m.source])).toEqual([[id, false, ATTENTION.source]]);
  expect(await values(page, id, [[images[1], 4.5, 2.5]])).toEqual([5082]);
});

test("on a slide, whole and in tiles: values lie where they were given, are saved and read back", async ({ page }, testInfo) => {
  test.slow();
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const S = await load();
  const wasm = await F.loadWasm();
  const slide = F.syntheticSlide(wasm, { ...S.SLIDE, tile: 256, levels: [1, 3, 11], objectiveLensPower: 20 });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-map-code-"));
  try {
    const openSlide = async (name, more = []) => {
      await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
      await openFolder(page, writeSlideFiles(tmp, name, [...slide, ...more]));
      await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid && DV.viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.isDrawn); }), { timeout: 30000 }).toBe(true);
    };
    await openSlide("one");
    // One value for each 50 pixels of the slide, in three tiles of 30 x 41 values, of which one reaches over the end. The fourth isn't there.
    const id = await page.evaluate(async (base) => {
      const { selectedSeries: series } = DV.viewportGrid.activeController;
      const tile = (row, column) => ({ tile: { row, column }, data: Float64Array.from({ length: 40 * 41 }, (_, i) => (row + Math.floor(i / 41)) * 100 + column + (i % 41)) });
      return DV.viewerExtensions.parametricMaps.create({ ...base, on: { series: series.seriesInstanceUID }, level: { totalRows: 61, totalColumns: 82 }, size: [40, 41], planes: [tile(0, 0), tile(0, 41), tile(40, 41)] });
    }, ATTENTION);
    expect(id).toMatch(/^2\.25\./);
    await ready(page);
    const base = { sop: slide[0].sop, frame: 0 };
    const [px, py] = [S.SLIDE.columns / 82, S.SLIDE.rows / 61];
    const small = { sop: await page.evaluate(() => { const { studyEntry: e, selectedSeries: s } = DV.viewportGrid.activeController; return DV.segmentationSlideOfSeries(e, s).levels.at(-1).sop; }), frame: 0 };
    const points = [[base, 0.5 * px, 0.5 * py], [base, 81.5 * px, 60.5 * py], [base, 45.2 * px, 12.7 * py], [base, 3 * px, 50 * py]];
    expect(await values(page, id, points)).toEqual([0, 6081, 1245, null]);
    if (small.sop !== base.sop) expect(await values(page, id, [[small, 1, 1]])).toEqual([0]);
    await settle(page);
    const file = await save(page, testInfo);
    await reload(page);
    await openSlide("two", [{ name: "MAP/1", bytes: fs.readFileSync(file) }]);
    await readBack(page);
    const [read] = await list(page);
    expect(read.saved).toBe(true);
    expect(await values(page, read.id, points)).toEqual([0, 6081, 1245, null]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
