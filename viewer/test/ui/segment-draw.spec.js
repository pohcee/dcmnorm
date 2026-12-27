// Drawing segments (src/viewer/segmentation-tools.js, segmentation-edit.js) with the mouse and the keys, on every kind of 2D image, and the same from
// code (src/extensions/segmentations.js). What has to be in a mask is worked out here from the pointer's way over the image.
const { test, expect } = require("./fixtures");
const { load, open, pane, settle } = require("./segment-helpers");

const SIZE = { rows: 33, columns: 35 };
const row = (page, name) => page.locator("#segments-list .seg-row", { hasText: name });

// Where a point of the image is in the window; `cell`: of a tile.
const at = (page, [x, y], cell) => page.evaluate(([p, cell]) => {
  const c = DV.viewportGrid.activeController;
  const [sx, sy] = c.measureOverlay.context(cell == null ? undefined : { cell }).projection.toScreen(p);
  const box = c.measureOverlay._local({ clientX: 0, clientY: 0 });
  return [sx - box[0], sy - box[1]];
}, [[x, y], cell]);

async function stroke(page, points, { cell = null, key = null } = {}) {
  if (key) await page.keyboard.down(key);
  for (const [i, point] of points.entries()) {
    const [x, y] = await at(page, point, cell);
    await page.mouse.move(x, y);
    if (!i) await page.mouse.down();
  }
  await page.mouse.up();
  if (key) await page.keyboard.up(key);
  await settle(page);
}

const setBrush = (page, pixels) => page.evaluate((n) => DV.segmentationEditor.setTool({ size: n / 33 }), pixels);
const press = (page, key) => page.keyboard.press(key);
const mode = (page) => page.evaluate(() => DV.viewportGrid.activeController.viewerToolMode);

// The masks that were made here: [{name, planes: {"<sop's last part>/<frame>": [pixel numbers]}}]
const masks = (page) => page.evaluate(async () => {
  const out = [];
  const api = DV.viewerExtensions.segmentations;
  for (const one of api.list()) {
    if (DV.segmentations.record(one.id).sop) continue;
    for (const segment of one.segments) {
      const { planes } = await api.mask({ segmentation: one.id, segment: segment.uid });
      out.push({ name: segment.name, planes: Object.fromEntries(planes.map((p) => [`${p.on.sop.split(".").pop()}/${p.on.frame}`, [...p.data].flatMap((v, i) => (v ? [i] : []))])) });
    }
  }
  return out;
});

// The pixels whose centre is within `radius` columns of the way (`ratio`: the height of a pixel in widths), or under one of its points.
function under(points, radius, ratio = 1) {
  const out = [];
  const near = (x, y, [ax, ay], [bx, by]) => {
    const [dx, dy, u, v] = [bx - ax, (by - ay) * ratio, x - ax, (y - ay) * ratio];
    const t = dx || dy ? Math.max(0, Math.min(1, (u * dx + v * dy) / (dx * dx + dy * dy))) : 0;
    return Math.hypot(u - t * dx, v - t * dy);
  };
  for (let y = 0; y < SIZE.rows; y++) {
    for (let x = 0; x < SIZE.columns; x++) {
      const isIn = points.some((p, i) => near(x + 0.5, y + 0.5, points[Math.max(0, i - 1)], p) <= radius || (Math.floor(p[0]) === x && Math.floor(p[1]) === y));
      if (isIn) out.push(y * SIZE.columns + x);
    }
  }
  return out;
}

// Along pixels' centres with a brush of 3.5: no centre is within a fifth of a pixel of its edge, so that a pointer's rounding changes nothing.
const WAY = [[8.5, 9.5], [20.5, 9.5], [20.5, 21.5]];
const BACK = [[20.5, 21.5], [20.5, 15.5]];
const KINDS = { ct: ["6/0", 0.8 / 0.7], dx: ["33/0", 1], us: ["40/0", 1], color: ["63/0", 1] };

for (const [kind, [plane, ratio]] of Object.entries(KINDS)) {
  test(`brush, eraser, undo and redo: ${kind}`, async ({ page }, testInfo) => {
    await open(page, testInfo, kind, []);
    const shown = await page.evaluate(() => {
      const c = DV.viewportGrid.activeController;
      return `${c.getSelectedImageInstance().sopInstanceUID.split(".").pop()}/${c.selectedFrameIndex || 0}`;
    });
    await setBrush(page, 3.5);
    await press(page, "b");
    expect(await mode(page)).toBe("segment-brush");
    await stroke(page, WAY);
    const drawn = under(WAY, 1.75, ratio);
    expect(drawn.length).toBeGreaterThan(60);
    expect(await masks(page)).toEqual([{ name: "Segment 1", planes: { [shown]: drawn } }]);
    if (kind !== "ct") expect(shown).toBe(plane);
    await press(page, "r");
    await stroke(page, BACK);
    const left = drawn.filter((i) => !under(BACK, 1.75, ratio).includes(i));
    expect(left.length).toBeLessThan(drawn.length);
    expect(await masks(page)).toEqual([{ name: "Segment 1", planes: { [shown]: left } }]);
    // Shift turns the eraser into a brush.
    await stroke(page, BACK, { key: "Shift" });
    expect((await masks(page))[0].planes[shown]).toEqual([...new Set([...left, ...under(BACK, 1.75, ratio)])].sort((a, b) => a - b));
    await press(page, "Control+z");
    expect((await masks(page))[0].planes[shown]).toEqual(left);
    await press(page, "Control+z");
    expect((await masks(page))[0].planes[shown]).toEqual(drawn);
    await press(page, "Control+z");
    expect(await masks(page)).toEqual([]);
    for (let i = 0; i < 2; i++) await press(page, "Control+Shift+z");
    expect((await masks(page))[0].planes[shown]).toEqual(left);
  });
}

test("what is drawn is the same pixels at every zoom, rotation and flip", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  await setBrush(page, 3.5);
  await press(page, "b");
  const wanted = under(WAY, 1.75, 0.8 / 0.7);
  for (const zoom of [1, 0.5, 1.7]) {
    for (const rotation of [0, 90, 180, 270]) {
      for (const [flipH, flipV] of [[false, false], [true, false], [false, true]]) {
        await page.evaluate((view) => {
          const c = DV.viewportGrid.activeController;
          c.viewerImageState = { ...c.viewerImageState, ...view };
          c.applyViewerImageState();
        }, { zoom, rotation, flipH, flipV, panX: 9, panY: -5 });
        await stroke(page, WAY);
        const [made] = await masks(page);
        expect(Object.values(made.planes), JSON.stringify({ zoom, rotation, flipH, flipV })).toEqual([wanted]);
        await press(page, "Control+z");
      }
    }
  }
});

test("on a loop: only the frame that is shown, and playing stops", async ({ page }, testInfo) => {
  await open(page, testInfo, "us", []);
  await setBrush(page, 3.5);
  await press(page, "b");
  await page.evaluate(() => DV.viewportGrid.activeController.startMultiframePlayback());
  await page.waitForTimeout(700);
  await stroke(page, [[8.5, 9.5]]);
  const [frame, isPlaying] = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    return [c.selectedFrameIndex, !!c.isPlaying];
  });
  expect(isPlaying).toBe(false);
  expect(await masks(page)).toEqual([{ name: "Segment 1", planes: { [`40/${frame}`]: under([[8.5, 9.5]], 1.75) } }]);
});

test("in tiles: the image of the cell that is drawn on; between two cells nothing", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  await page.evaluate(() => DV.viewportGrid.activeController.setTileGrid("2x2"));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.tileMode.isDrawn)).toBe(true);
  await setBrush(page, 3.5);
  await press(page, "b");
  await stroke(page, [[8.5, 9.5], [14.5, 9.5]], { cell: 0 });
  await stroke(page, [[8.5, 20.5]], { cell: 3 });
  const [made, ...more] = await masks(page);
  expect(more).toEqual([]);
  const planes = Object.values(made.planes);
  expect(planes).toEqual([under([[8.5, 9.5], [14.5, 9.5]], 1.75, 0.8 / 0.7), under([[8.5, 20.5]], 1.75, 0.8 / 0.7)]);
});

test("a ball goes through the slices that it reaches", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  await page.evaluate(() => DV.segmentationEditor.setTool({ size: 10 / 33, ball: true }));
  await page.evaluate(() => { // the third slice of five
    const c = DV.viewportGrid.activeController;
    while (!c.getSelectedImageInstance().sopInstanceUID.endsWith(".6") && c.stepImageSelection(1));
  });
  await settle(page);
  await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid.activeController; return c._drawnKey === c._frameKey(c.getSelectedImageInstance(), 0); })).toBe(true);
  await press(page, "b");
  await stroke(page, [[17.6, 16.4]]);
  const [{ planes }] = await masks(page);
  // 5 columns of 0.7 mm: 3.5 mm, over slices 2.5 mm apart.
  const smaller = Math.sqrt(3.5 ** 2 - 2.5 ** 2) / 0.7;
  expect(planes).toEqual({ "5/0": under([[17.6, 16.4]], smaller, 0.8 / 0.7), "6/0": under([[17.6, 16.4]], 5, 0.8 / 0.7), "7/0": under([[17.6, 16.4]], smaller, 0.8 / 0.7) });
});

test("outlines: freehand and polygon fill, cut out, close, drop", async ({ page }, testInfo) => {
  await open(page, testInfo, "dx", []);
  const choose = (name) => page.evaluate((n) => DV.segmentTools.choose(DV.viewportGrid.activeController, n, { keep: true }), name);
  const inside = (x0, y0, x1, y1) => {
    const out = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) out.push(y * SIZE.columns + x);
    return out;
  };
  await choose("freehand");
  await stroke(page, [[5.1, 5.1], [15.9, 5.1], [15.9, 12.9], [5.1, 12.9]]);
  expect(await masks(page)).toEqual([{ name: "Segment 1", planes: { "33/0": inside(5, 5, 16, 13) } }]);
  const click = async (point) => {
    const [x, y] = await at(page, point);
    await page.mouse.click(x, y, { delay: 5 });
  };
  await choose("polygon");
  await page.keyboard.down("Shift"); // cut out
  await click([8.1, 7.1]);
  await page.keyboard.up("Shift");
  await click([11.9, 7.1]);
  await click([30.2, 30.2]);
  await press(page, "Backspace");
  await click([11.9, 9.9]);
  await click([8.1, 9.9]);
  await press(page, "Enter");
  const hole = new Set(inside(8, 7, 12, 10));
  expect((await masks(page))[0].planes["33/0"]).toEqual(inside(5, 5, 16, 13).filter((i) => !hole.has(i)));
  // Escape drops it; the first point closes it.
  await click([20.1, 20.1]);
  await click([25.1, 20.1]);
  await press(page, "Escape");
  expect(await page.evaluate(() => DV.viewportGrid.activeController.segmentTool.isBusy)).toBe(false);
  await click([20.1, 20.1]);
  await click([25.9, 20.1]);
  await click([25.9, 25.9]);
  await click([20.1, 25.9]);
  await click([20.1, 20.1]);
  expect((await masks(page))[0].planes["33/0"].filter((i) => i >= 20 * SIZE.columns)).toEqual(inside(20, 20, 26, 26));
});

test("the Segments tab: a new segment, its name and code, one takes pixels from the other, lock, delete", async ({ page }, testInfo) => {
  await open(page, testInfo, "dx", []);
  await expect(page.getByRole("tab", { name: "Segments" })).toBeHidden();
  await setBrush(page, 6);
  await press(page, "b");
  await stroke(page, [[10.2, 10.3]]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await row(page, "Segment 1").locator(".seg-name").click();
  const name = page.getByRole("combobox", { name: "Name of the segment" });
  await name.fill("Lung");
  await name.press("Enter");
  await expect(row(page, "Lung")).toBeVisible();
  await page.locator("#segments-list").getByRole("button", { name: "New segment" }).click();
  await expect(page.locator("#segments-list .seg-row")).toHaveCount(2);
  await expect(page.locator("#segments-list .seg-row.active")).toContainText("Segment 1");
  await stroke(page, [[12.2, 10.3]]);
  const [first, second] = await masks(page);
  expect(second.planes["33/0"]).toEqual(under([[12.2, 10.3]], 3));
  expect(first.planes["33/0"]).toEqual(under([[10.2, 10.3]], 3).filter((i) => !second.planes["33/0"].includes(i)));
  expect(await page.evaluate(() => DV.segmentations.all()[0].model.segments.map((s) => [s.type.value, s.category.value]))).toEqual([["39607008", "91723000"], ["85756007", "85756007"]]);
  await row(page, "Lung").locator(".seg-name").click();
  await row(page, "Lung").getByRole("button", { name: "Lock", exact: true }).click();
  await stroke(page, [[25.2, 25.3]]);
  expect((await masks(page))[0].planes).toEqual(first.planes);
  await expect(page.locator("#viewer")).toContainText("Lung is locked");
  await row(page, "Lung").getByRole("button", { name: "Unlock" }).click();
  await row(page, "Lung").getByRole("button", { name: "Delete" }).click();
  await expect(page.locator("#segments-list .seg-row")).toHaveCount(1);
  await press(page, "Control+z");
  await expect(page.locator("#segments-list .seg-row")).toHaveCount(2);
  expect((await masks(page))[0].planes).toEqual(first.planes);
});

test("the Segments tab: a list that is drawn again while a name is being typed keeps the field, its text and what is selected", async ({ page }, testInfo) => {
  await open(page, testInfo, "dx", []);
  await setBrush(page, 6);
  await press(page, "b");
  await stroke(page, [[10.2, 10.3]]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await row(page, "Segment 1").locator(".seg-name").click();
  const name = page.getByRole("combobox", { name: "Name of the segment" });
  await settle(page); // the click draws the list again
  await name.selectText();
  await page.evaluate(() => DV.segmentationPanel.refresh()); // as when sizes come in, or the storage answers
  await page.keyboard.insertText("Lun");
  await page.evaluate(() => DV.segmentationPanel.refresh());
  await page.keyboard.insertText("g");
  await press(page, "Enter");
  await expect(page.locator("#segments-list .seg-row .seg-text")).toHaveText("Lung");
  expect(await page.evaluate(() => DV.segmentations.all()[0].model.segments.map((s) => [s.type.value, s.category.value]))).toEqual([["39607008", "91723000"]]);
});

test("the Segments tab: a list that is drawn again keeps what hasn't changed, so that a click on it isn't lost", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  await setBrush(page, 6);
  await press(page, "b");
  await stroke(page, [[10.2, 10.3]]);
  await page.getByRole("tab", { name: "Segments" }).click();
  const size = row(page, "Segment 1").locator(".seg-size");
  await expect(size).toHaveText(/\d/);
  const before = await size.textContent();
  const eye = row(page, "Segment 1").locator(".seg-eye");
  await eye.evaluate((el) => { window.__eye = el; });
  const box = await eye.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // Another size, which is what comes a moment after something was painted.
  await page.evaluate(() => {
    const { model } = DV.segmentations.all()[0];
    model.measure = () => ({ pixels: 1, volumeMl: 77, areaMm2: null });
    DV.segmentationPanel.refresh();
  });
  await expect(size).not.toHaveText(before);
  expect(await page.evaluate(() => window.__eye.isConnected)).toBe(true);
  await page.mouse.up();
  await expect(eye).toHaveAttribute("aria-pressed", "false");
});

test("a file's segmentation is changed in a copy, which has the same pixels and can be copied to the next image", async ({ page }, testInfo) => {
  const S = await open(page, testInfo, "ct", ["binary"]);
  await page.evaluate(() => DV.segmentations.goTo({ segmentation: DV.segmentations.all()[0].id }));
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.locator("#segments-list").getByRole("button", { name: "Edit a copy" }).click();
  await expect.poll(async () => (await masks(page)).length).toBe(2);
  const wanted = [1, 2].map((label) => Object.fromEntries([0, 1, 2, 3, 4].map((k) => {
    const pixels = [];
    for (let y = 0; y < 33; y++) for (let x = 0; x < 35; x++) if (S.labelAt(k, x, y) === label) pixels.push(y * 35 + x);
    return [`${4 + k}/0`, pixels];
  }).filter(([, pixels]) => pixels.length)));
  expect((await masks(page)).map((m) => m.planes)).toEqual(wanted);
  expect(await page.evaluate(() => DV.segmentations.all().map((r) => [r.isOwn, r.visible]))).toEqual([[false, false], [true, true]]);
  // The spleen of slices 1 and 2, on slice 3 too.
  await page.evaluate(() => {
    const copy = DV.segmentations.all()[1];
    DV.segmentationEditor.setActive({ segmentation: copy.id, segment: copy.model.segments[1].uid });
    const c = DV.viewportGrid.activeController;
    while (c.stepImageSelection(-1));
    c.stepImageSelection(1);
    c.stepImageSelection(1);
  });
  await page.evaluate(() => DV.segmentTools.key(DV.viewportGrid.activeController, "segment-copy-next"));
  await expect.poll(async () => (await masks(page))[1].planes["7/0"]).toEqual(wanted[1]["6/0"]);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.getSelectedImageInstance().sopInstanceUID.split(".").pop())).toBe("7");
});

// ---- the host ----

test("a tool that is hidden can't be reached: not by key, menu, toolbar or the pane's start", async ({ page }, testInfo) => {
  await open(page, testInfo, "dx", []);
  await expect(page.locator("#btn-tool-segment-group")).toBeVisible();
  const configure = (config) => page.evaluate((c) => DV.viewerConfig.configure(c), config);
  await configure({ tools: { hide: ["segment-eraser", "segment-undo"] } });
  await press(page, "r");
  expect(await mode(page)).not.toBe("segment-eraser");
  await press(page, "b");
  await stroke(page, [[8.3, 9.2]]);
  await press(page, "Control+z");
  expect(await masks(page)).toHaveLength(1);
  await page.locator("#btn-tool-segment-toggle").click();
  const panel = page.locator("#segment-tool-panel");
  await expect(panel.getByRole("button", { name: "Brush" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Eraser" })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await configure({ tools: { hide: ["segment"] } });
  await expect(page.locator("#btn-tool-segment-group")).toBeHidden();
  expect(await mode(page)).not.toMatch(/^segment/);
  await press(page, "b");
  expect(await mode(page)).not.toMatch(/^segment/);
  await pane(page).locator(".viewport-area").click({ button: "right" });
  await expect(page.locator(".vp-ctx-menu").first()).toBeVisible();
  await expect(page.locator(".vp-ctx-menu").first()).not.toContainText("segment");
  await press(page, "Escape");
  await configure({ tools: { hide: [], mouse: { left: "segment-brush" } } });
  await expect.poll(() => mode(page)).toBe("segment-brush");
  await configure({ allow: { segment: false } });
  await expect(page.locator("#btn-tool-segment-group")).toBeHidden();
  await expect.poll(() => mode(page)).not.toBe("segment-brush");
});

test("the host's labels: the reader picks one and can't rename it", async ({ page }, testInfo) => {
  await open(page, testInfo, "dx", []);
  const labels = [
    { id: "les", name: "Lesion", color: "#ff0000", type: { value: "52988006", scheme: "SCT", meaning: "Lesion" } },
    { id: "bone", name: "Bone", color: "#00ff00" },
  ];
  await page.evaluate((l) => DV.viewerConfig.configure({ segmentation: { labels: l } }), labels);
  await press(page, "b");
  await stroke(page, [[8.3, 9.2]]);
  await page.getByRole("tab", { name: "Segments" }).click();
  await row(page, "Lesion").locator(".seg-name").click();
  await expect(page.getByRole("combobox", { name: "Name of the segment" })).toHaveCount(0);
  await expect(row(page, "Lesion").locator("input[type=color]")).toBeDisabled();
  await page.locator("#segments-list select[data-seg-label]").selectOption("bone");
  await expect(row(page, "Bone")).toBeVisible();
  expect(await page.evaluate(() => DV.viewerExtensions.segmentations.list()[0].segments.map((s) => [s.label.id, s.name, s.color]))).toEqual([["bone", "Bone", "#00ff00"]]);
  await page.evaluate(() => DV.viewerConfig.configure({ segmentation: { labels: [{ id: "x", name: "X", color: "#0000ff" }] } }));
  await page.evaluate(() => DV.segmentationPanel.render());
  await expect(page.locator("#segments-list select[data-seg-label]")).toContainText("Bone (no longer in the list)");
});

test("code makes the same masks as a hand, tells who changed what, and a refusal changes nothing", async ({ page }, testInfo) => {
  await open(page, testInfo, "dx", []);
  await setBrush(page, 3.5);
  await press(page, "b");
  await stroke(page, WAY);
  const told = await page.evaluate(async (pixels) => {
    const api = DV.viewerExtensions.segmentations;
    const [series] = DV.studyStore.getEntry(DV.getStudyUid()).seriesList;
    const sop = series.instances[0].sopInstanceUID;
    const all = [];
    const off = DV.viewerExtensions.hear("segmentations-changed", ({ changes }) => all.push(...changes));
    const wait = () => new Promise((resolve) => setTimeout(resolve, 60));
    await wait();
    all.length = 0;
    const label = { id: "m", name: "Model", color: "#00aaff" };
    const source = { kind: "automatic", name: "net", version: "2" };
    const id = await api.create({ on: { series: series.seriesInstanceUID }, title: "By code" });
    const data = new Uint8Array(33 * 35);
    for (const i of pixels) data[i] = 1;
    const mask = { size: [33, 35], planes: [{ on: { sop, frame: 0 }, encoding: "bytes", data }] };
    const segment = await api.add(id, { label, source }, mask);
    const ref = { segmentation: id, segment };
    const codes = {};
    const before = JSON.stringify([api.list(), [...(await api.mask(ref)).planes[0].data]]);
    const refused = {
      size: () => api.update(ref, { mask: { ...mask, size: [35, 33] } }),
      frame: () => api.update(ref, { mask: { ...mask, planes: [{ ...mask.planes[0], on: { sop, frame: 3 } }] } }),
      twice: () => api.update(ref, { mask: { ...mask, planes: [mask.planes[0], mask.planes[0]] } }),
      short: () => api.update(ref, { mask: { ...mask, planes: [{ ...mask.planes[0], data: new Uint8Array(4) }] } }),
      runs: () => api.update(ref, { mask: { ...mask, planes: [{ on: { sop }, encoding: "rle", order: "rows", counts: [1, 2] }] } }),
      label: () => api.add(id, { label: { id: "a" }, source }),
      source: () => api.add(id, { label, source: { kind: "automatic" } }),
      owner: () => api.remove({ segmentation: DV.segmentations.all()[0].id, segment: "none" }),
      file: () => api.importObject(new Uint8Array(200)),
    };
    for (const [name, call] of Object.entries(refused)) codes[name] = await call().then(() => "taken", (error) => error.code);
    const isSame = before === JSON.stringify([api.list(), [...(await api.mask(ref)).planes[0].data]]);
    const rle = (await api.mask(ref, { encoding: "rle", order: "columns" })).planes[0];
    await wait();
    api.setActive(ref);
    off();
    return { all, codes, isSame, rle: rle.counts.reduce((a, b) => a + b, 0), summary: api.list()[1].segments[0] };
  }, under(WAY, 1.75));
  const [byHand, byCode] = await masks(page);
  expect(byCode.planes).toEqual(byHand.planes);
  expect(told.isSame).toBe(true);
  expect(told.rle).toBe(33 * 35);
  expect(told.codes).toEqual({ size: "DV_SEG_GRID", frame: "DV_SEG_GRID", twice: "DV_SEG_GRID", short: "DV_SEG_ENCODING", runs: "DV_SEG_ENCODING", label: "DV_SEG_LABEL", source: "DV_SEG_LABEL", owner: "DV_SEG_GRID", file: "DV_SEG_ENCODING" });
  expect(told.all.map((c) => [c.what, c.by])).toEqual([["added", "code"], ["added", "code"], ["mask", "code"]]);
  expect(told.summary).toMatchObject({ name: "Model", edited: false, source: { kind: "automatic", name: "net", version: "2" } });
  // The reader goes on with it; then it isn't the model's alone any more. Undo gives the model's back.
  await stroke(page, [[30.2, 30.3]]);
  const edited = () => page.evaluate(() => DV.viewerExtensions.segmentations.list()[1].segments[0].edited);
  expect(await edited()).toBe(true);
  await press(page, "Control+z");
  expect(await edited()).toBe(false);
  expect((await masks(page))[1].planes).toEqual(byHand.planes);
});

test("a finished SEG of a model: read-only, shown, and the reader's in a copy", async ({ page }, testInfo) => {
  const S = await load();
  await open(page, testInfo, "ct", []);
  const bytes = Array.from(S.segFile("binary"));
  const got = await page.evaluate(async (list) => {
    const api = DV.viewerExtensions.segmentations;
    const id = await api.importObject(new Uint8Array(list));
    const [one] = api.list();
    const { planes } = await api.mask({ segmentation: id, segment: one.segments[0].uid });
    return { one, id, n: planes.map((p) => p.data.reduce((a, b) => a + b, 0)), refused: await api.remove({ segmentation: id }).catch((e) => e.code) };
  }, bytes);
  expect(got.one).toMatchObject({ id: got.id, readOnly: true, saved: false, segments: [{ name: "Liver" }, { name: "Spleen" }] });
  expect(got.n).toEqual([165, 165, 3]);
  expect(got.refused).toBe("DV_SEG_LOCKED");
  await page.getByRole("tab", { name: "Segments" }).click();
  await page.locator("#segments-list").getByRole("button", { name: "Edit a copy" }).click();
  await expect(page.locator("#segments-list .seg-group")).toHaveCount(2);
});

test("a call that is refused after its mask was read changes nothing, not even what is dashed; a locked segment keeps its segmentation", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  const got = await page.evaluate(async () => {
    const api = DV.viewerExtensions.segmentations;
    const editor = DV.segmentationEditor;
    const study = DV.studyStore.getEntry(DV.getStudyUid());
    const series = study.seriesList.find((s) => DV.getSeriesImageInstances(s).length);
    const [{ sopInstanceUID: sop }] = DV.getSeriesImageInstances(series);
    const id = await api.create({ on: { series: series.seriesInstanceUID } });
    const label = { id: "a", name: "A", color: "#ff0000", category: { value: "1", scheme: "99T", meaning: "c" }, type: { value: "2", scheme: "99T", meaning: "t" } };
    const segment = await api.add(id, { label, source: { kind: "manual" } });
    const ref = { segmentation: id, segment: segment.segment || segment };
    const found = DV.segmentations.find(ref).segment;
    const { change } = editor;
    editor.change = () => { throw Object.assign(new Error("a stroke is being drawn"), { code: "DV_SEG_LOCKED" }); };
    const refused = await api.update(ref, { label: { ...label, name: "B" }, dashed: [{ sop, frame: 0 }] }).catch((e) => e.code);
    editor.change = change;
    const dashed = found.dashed ? found.dashed.size : 0;
    await api.update(ref, { dashed: [{ sop, frame: 0 }] });
    const after = found.dashed.size;
    found.locked = true;
    const whole = await api.remove({ segmentation: id }).catch((e) => e.code);
    const kept = api.list().length;
    found.locked = false;
    await api.remove({ segmentation: id });
    return { refused, dashed, name: found.name, after, whole, kept, left: api.list().length };
  });
  expect(got).toEqual({ refused: "DV_SEG_LOCKED", dashed: 0, name: "A", after: 1, whole: "DV_SEG_LOCKED", kept: 1, left: 0 });
});

test("code gives the reader a tool with a label: its own segment, and another tool keeps the label", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  const got = await page.evaluate(async () => {
    const api = DV.viewerExtensions.segmentations;
    const c = DV.viewportGrid.activeController;
    const on = { series: c.selectedSeries.seriesInstanceUID };
    const label = { id: "a", name: "Alpha", color: "#4fc3f7" };
    // The reader can't change it, its maker can; and it is kept elsewhere.
    const id = await api.create({ on, readOnly: true, keep: false });
    const [{ rows, columns }] = DV.segmentations.record(id).model.grid.planes;
    const sop = c.getSelectedImageInstance().sopInstanceUID;
    const mask = { size: [rows, columns], planes: [{ on: { sop }, encoding: "rle", order: "rows", counts: [0, 5, rows * columns - 5] }] };
    const uid = await api.add(id, { label, source: { kind: "manual" } }, mask);
    await api.update({ segmentation: id, segment: uid }, { dashed: [{ sop }] });
    const { planes } = await api.mask({ segmentation: id, segment: uid }, { encoding: "rle" });
    const wrong = await api.update({ segmentation: id, segment: uid }, { dashed: [{ sop: "1.2.3" }] }).catch((e) => e.code);
    return { counts: planes[0].counts.slice(0, 2), wrong, dashed: DV.segmentations.record(id).model.segments[0].dashed.size, steps: DV.segmentationEditor.done.length, id };
  });
  expect(got).toMatchObject({ counts: [0, 5], wrong: "DV_SEG_GRID", dashed: 1, steps: 0 });
  await page.evaluate(() => DV.viewerConfig.setPen({ extension: "host.x", mode: "segment-brush", label: { id: "a", name: "Alpha", color: "#4fc3f7" }, keep: true }));
  await page.evaluate(() => DV.viewportGrid.activeController.setViewerToolMode("segment-brush"));
  await stroke(page, [[30.2, 30.3]]);
  const list = () => page.evaluate(() => DV.viewerExtensions.segmentations.list().map(({ extension, segments }) => [extension, segments.map(({ label }) => label.id)]));
  await expect.poll(list).toEqual([[null, ["a"]], ["host.x", ["a"]]]); // not into the read-only one
  await press(page, "r");
  expect(await page.evaluate(() => [DV.viewportGrid.activeController.viewerToolMode, DV.viewerConfig.pen().label.id])).toEqual(["segment-eraser", "a"]);
  await stroke(page, [[30.2, 30.3]]);
  await expect.poll(() => page.evaluate(() => DV.viewerExtensions.segmentations.list()[1].segments[0].frames)).toBe(0);
});

test("a list drawn again shows the choice that it is given, also one that wasn't there before", async ({ page }, testInfo) => {
  await open(page, testInfo, "ct", []);
  const got = await page.evaluate(() => {
    const box = document.createElement("div");
    const html = (chosen, names) => `<select data-seg-key="a">${names.map((n) => `<option value="${n}"${n === chosen ? " selected" : ""}>${n}</option>`).join("")}</select>`;
    const out = [];
    for (const [chosen, names] of [["a", ["a", "b"]], ["c", ["a", "b", "c"]], ["b", ["a", "b", "c", "d"]], ["a", ["a", "b"]]]) {
      DV.segmentationPanel.redraw(box, html(chosen, names));
      const select = box.firstChild;
      out.push([select.value, select === (window.__first ||= select)]);
    }
    return out;
  });
  expect(got).toEqual([["a", true], ["c", true], ["b", true], ["a", true]]);
});
