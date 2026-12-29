// Going through a scan by slice and time point (src/viewer/time-browse.js, docs/viewer.md "Scans over time").
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

const kit = () => import(path.join(__dirname, "../time-fixtures.mjs"));
const inPane = (page, fn, arg) => page.evaluate(`(${fn})(DV.viewportGrid.controllers[0], ${JSON.stringify(arg)})`);

async function open(page, testInfo, files) {
  const paths = files.map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, paths);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}
const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();
const bar = (page) => pane(page).locator(".time-bar");
const line = (page) => pane(page).locator(".hud-subtitle");
const says = (page, text) => expect(line(page)).toContainText(text);
// The image that is drawn, as {t, k} of the files.
const drawn = async (page, files) => {
  const key = await inPane(page, (c) => c._drawnKey);
  const file = files.find(({ sop }) => key.split(":")[0] === sop);
  return file && { t: file.t, k: file.k };
};

// c.seen: "t/k" of each image drawn from now on.
const noteDrawn = (page) => inPane(page, (c) => {
  c.seen = [];
  const nothing = c._nothingShown;
  c._nothingShown = function (...a) {
    nothing.apply(this, a);
    const at = this.time.place();
    if (this._drawnKey) this.seen.push(`${at.t}/${at.k}`);
  };
});

test("the wheel and Up/Down go through the slices, Left/Right and the bar through time", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  const files = timeScan();
  await open(page, testInfo, files);
  await expect(bar(page)).toBeVisible();
  await says(page, "Slice 1/6 · Time 1/5");
  await expect(bar(page).locator(".time-text")).toHaveText("1/5 · 0 s");
  await pane(page).locator(".viewport-area").hover();
  await page.mouse.wheel(0, 100);
  await says(page, "Slice 2/6 · Time 1/5");
  await page.keyboard.press("ArrowDown");
  await says(page, "Slice 3/6 · Time 1/5");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await says(page, "Slice 3/6 · Time 3/5");
  await expect(bar(page).locator(".time-text")).toHaveText("3/5 · 4 s");
  await expect.poll(() => drawn(page, files)).toEqual({ t: 2, k: 2 });
  await page.keyboard.press("End");
  await says(page, "Slice 6/6 · Time 3/5");
  await page.keyboard.press("ArrowDown");
  await says(page, "Slice 6/6 · Time 3/5");
  await bar(page).locator(".time-next").click();
  await bar(page).locator(".time-next").click();
  await says(page, "Slice 6/6 · Time 5/5");
  await expect(bar(page).locator(".time-next")).toBeDisabled();
  await bar(page).locator(".time-range").fill("2");
  await says(page, "Slice 6/6 · Time 2/5");
  await expect.poll(() => drawn(page, files)).toEqual({ t: 1, k: 5 });
  // The slider let go: the arrows are the pane's.
  await bar(page).locator(".time-range").click();
  await says(page, "Time 3/5");
  await page.keyboard.press("ArrowUp");
  await says(page, "Slice 5/6 · Time 3/5");
});

test("one slice plays through time, a wheel step goes on with the next, and Stop stays", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  const files = timeScan({ order: "slice" });
  await open(page, testInfo, files);
  await expect(page.locator("#multiframe-frame-label")).toHaveText("Time 1/5");
  await expect(page.locator("#multiframe-fps")).toHaveValue("5");
  await noteDrawn(page);
  await bar(page).locator(".time-play").click();
  await expect.poll(() => inPane(page, (c) => new Set(c.seen).size)).toBe(5);
  expect(await inPane(page, (c) => c.seen.every((at) => at.endsWith("/0")))).toBe(true);
  await pane(page).locator(".viewport-area").hover();
  await page.mouse.wheel(0, 100);
  await says(page, "Slice 2/6");
  await expect.poll(() => inPane(page, (c) => new Set(c.seen.filter((at) => at.endsWith("/1"))).size)).toBe(5);
  await expect(bar(page).locator(".time-play")).toHaveAttribute("aria-pressed", "true");
  await bar(page).locator(".time-play").click();
  await expect(bar(page).locator(".time-play")).toHaveAttribute("aria-pressed", "false");
  const at = await line(page).textContent();
  await page.waitForTimeout(500);
  await expect(line(page)).toHaveText(at);
});

test("time points that are each a series: the pane goes from one to the other as it is", async ({ page }, testInfo) => {
  const { timeScan, clock, text } = await kit();
  const names = ["PRE", "ARTERIAL", "PORTAL VENOUS", "DELAYED"];
  const files = timeScan({ points: 4, series: (t) => t + 1, description: (t) => `ABDOMEN ${names[t]}`, tags: (t) => ({ "00080032": text("TM", clock(36000 + 30 * t)) }) });
  await open(page, testInfo, files);
  await says(page, "Slice 1/6 · Time 1/4");
  await inPane(page, (c) => {
    c.viewerImageState.zoom = 2;
    c.applyViewerImageState();
    return c.updateWindowLevel(300, 500);
  });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  await says(page, "Slice 2/6 · Time 2/4");
  await expect(pane(page).locator(".hud-title")).toContainText("ARTERIAL");
  await expect.poll(() => drawn(page, files)).toEqual({ t: 1, k: 1 });
  expect(await inPane(page, (c) => [c.viewerImageState.zoom, c.currentWindowCenter, c.currentWindowWidth])).toEqual([2, 300, 500]);
  await expect(bar(page).locator(".time-text")).toHaveText("2/4 · 30 s");
  await noteDrawn(page);
  await bar(page).locator(".time-play").click();
  await expect.poll(() => inPane(page, (c) => [...new Set(c.seen)].sort())).toEqual(["0/1", "1/1", "2/1", "3/1"]);
  await bar(page).locator(".time-play").click();
});

test("the frames of one enhanced object", async ({ page }, testInfo) => {
  const { enhancedTimeScan } = await kit();
  await open(page, testInfo, enhancedTimeScan());
  await says(page, "Slice 1/6 · Time 1/5");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  await says(page, "Slice 2/6 · Time 2/5");
  expect(await inPane(page, (c) => c.selectedFrameIndex)).toBe(7);
  await noteDrawn(page);
  await bar(page).locator(".time-play").click();
  await expect.poll(() => inPane(page, (c) => [...new Set(c.seen)].sort())).toEqual(["0/1", "1/1", "2/1", "3/1", "4/1"]);
  await bar(page).locator(".time-play").click();
});

test("no bar for a volume taken once, for diffusion b-values, in a grid of tiles or with the tool hidden", async ({ page }, testInfo) => {
  const { timeScan, us } = await kit();
  const b = (t) => ({ "00189087": { vr: "FD", bytes: new Uint8Array(Float64Array.of(500 * t).buffer) }, "00080060": { vr: "CS", Value: ["MR"] } });
  await open(page, testInfo, timeScan({ modality: "MR", tags: b, points: 3 }));
  await expect(bar(page)).toBeHidden();
  await says(page, "Image 1/18");
  await open(page, testInfo, timeScan({ points: 1 }));
  await expect(bar(page)).toBeHidden();
  await open(page, testInfo, timeScan());
  await expect(bar(page)).toBeVisible();
  await inPane(page, (c) => c.setTileGrid("2x2"));
  await expect(bar(page)).toBeHidden();
  await inPane(page, (c) => c.setTileGrid("1x1"));
  await expect(bar(page)).toBeVisible();
});

// ---- MPR and 3D ----

const enter = async (page, view) => {
  await inPane(page, (c, v) => c.setMprView(v), view);
  await page.waitForFunction(() => { const { mprController: m } = DV.viewportGrid.controllers[0]; return m.active && !m.buildingVolume && m.gpuMode && m.controller.time.pointLine() && m.timePointState() === "shown"; });
};
// The value of the drawn plane at a place of the patient, read from the picture (WL 400, WW 800). The square is at (23, 23, any).
const valueAt = (page, point = [23, 23, 12.5]) => inPane(page, async (c, p) => {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const m = c.mprController;
  const { canvas } = m.gpuRenderer;
  const { width, height } = c.getViewportSize();
  const d = p.map((v, i) => v - m.origin[i]);
  const dot = (a) => a.reduce((n, v, i) => n + v * d[i], 0) / m.spacingMm;
  const at = [(width / 2 + dot(m.rowDir)) * (canvas.width / width), (height / 2 + dot(m.colDir)) * (canvas.height / height)];
  const copy = Object.assign(document.createElement("canvas"), { width: canvas.width, height: canvas.height });
  const ctx = copy.getContext("2d");
  ctx.drawImage(canvas, 0, 0);
  const [v] = ctx.getImageData(Math.round(at[0]), Math.round(at[1]), 1, 1).data;
  return Math.round((v / 255) * 80) * 10;
}, point);

const KINDS = {
  "one series": async ({ timeScan }) => timeScan({ order: "slice" }),
  "one enhanced object": async ({ enhancedTimeScan }) => enhancedTimeScan(),
  "a series for each": async ({ timeScan, clock, text }) => timeScan({ series: (t) => t + 1, description: (t) => `PHASE ${t + 1}`, tags: (t) => ({ "00080032": text("TM", clock(36000 + 30 * t)) }) }),
};
for (const [name, files] of Object.entries(KINDS)) {
  test(`MPR is of the time point that is chosen, ${name}`, async ({ page }, testInfo) => {
    const { CURVE } = await kit();
    await open(page, testInfo, await files(await kit()));
    await page.keyboard.press("ArrowRight");
    await says(page, "Time 2/5");
    await enter(page, "coronal");
    await inPane(page, (c) => c.mprController.setDepthFromPatientPoint([23, 23, 12.5]));
    await expect.poll(() => valueAt(page)).toBe(CURVE[1]);
    await says(page, "Time 2/5");
    const { origin, spacingMm } = await inPane(page, ({ mprController: { origin, spacingMm } }) => ({ origin, spacingMm }));
    await page.keyboard.press("ArrowRight");
    await says(page, "Time 3/5");
    await expect.poll(() => valueAt(page)).toBe(CURVE[2]);
    // The same plane at the same size.
    expect(await inPane(page, ({ mprController: { origin, spacingMm, currentView } }) => ({ origin, spacingMm, currentView }))).toEqual({ origin, spacingMm, currentView: "coronal" });
    await expect(bar(page).locator(".time-play")).toBeHidden();
    await bar(page).locator(".time-range").fill("5");
    await expect.poll(() => valueAt(page)).toBe(CURVE[4]);
    // Those that were passed on the way don't come later.
    for (let i = 0; i < 4; i += 1) await bar(page).locator(".time-previous").click();
    await expect.poll(() => valueAt(page)).toBe(CURVE[0]);
    await page.waitForTimeout(400);
    expect(await valueAt(page)).toBe(CURVE[0]);
    await expect(bar(page).locator(".time-text")).toHaveText(/^1\/5/);
    await bar(page).locator(".time-next").click();
    await enter(page, "3d");
    await says(page, "Time 2/5");
    await inPane(page, (c) => c.setMprView(null));
    await says(page, "Time 2/5");
    await expect.poll(async () => (await inPane(page, (c) => c.time.place())).t).toBe(1);
  });
}

test("a time point whose volume can't be made says so, and the others go on", async ({ page }, testInfo) => {
  const { timeScan, CURVE } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  await inPane(page, (c) => {
    c.mprController.setDepthFromPatientPoint([23, 23, 12.5]);
    const ask = c.source.wsRequest.bind(c.source);
    c.source.wsRequest = async (type, payload, ...rest) => {
      if (type === "studies.mprVolumeTexture" && payload.slices[0].sopInstanceUID === window.failsAt) throw Object.assign(new Error("not there"), { code: "TEST" });
      return ask(type, payload, ...rest);
    };
    window.failsAt = c.time.scan.image(1, 0).sop;
  });
  await page.keyboard.press("ArrowRight");
  await expect(bar(page).locator(".time-text")).toHaveText("2/5 could not be loaded");
  await expect(line(page)).not.toContainText("Time");
  await page.keyboard.press("ArrowRight");
  await says(page, "Time 3/5");
  await expect.poll(() => valueAt(page)).toBe(CURVE[2]);
});

test("a source that makes one volume of a series: MPR shows the first time point and says so", async ({ page }, testInfo) => {
  const { timeScan, CURVE } = await kit();
  await open(page, testInfo, timeScan());
  await inPane(page, (c) => {
    const can = c.source.can.bind(c.source);
    c.source.can = (capability) => capability !== "mprVolumeSlices" && can(capability);
  });
  await page.keyboard.press("ArrowRight");
  await says(page, "Time 2/5");
  await inPane(page, (c) => c.setMprView("coronal"));
  await page.waitForFunction(() => DV.viewportGrid.controllers[0].mprController.gpuMode);
  await inPane(page, (c) => c.mprController.setDepthFromPatientPoint([23, 23, 12.5]));
  await expect(bar(page).locator(".time-text")).toHaveText("MPR and 3D show the first time point");
  await expect(bar(page).locator(".time-next")).toBeDisabled();
  await expect.poll(() => valueAt(page)).toBe(CURVE[0]);
});

test("a volume in the cache that is refused: the pane goes back to the stack", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan({ points: 1 }));
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await inPane(page, (c) => {
    c.mprController.isResidentVolumeFor = () => false;
    c.mprController._loadGpuVolume = async (series, { cacheOnly } = {}) => {
      if (cacheOnly) throw Object.assign(new Error("its slices are of two sizes"), { code: "VOLUME_UNSUPPORTED" });
    };
    return c.setMprView("coronal");
  });
  await expect(page.locator("#status-text")).toHaveText("MPR is not available for this series: its slices are of two sizes");
  expect(await inPane(page, (c) => c.mprController.active)).toBe(false);
  expect(errors).toEqual([]);
});

test("a saved view of MPR has its time point", async ({ page }, testInfo) => {
  for (const files of [KINDS["one series"], KINDS["one enhanced object"]]) {
    const { CURVE } = await kit();
    await open(page, testInfo, await files(await kit()));
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await enter(page, "coronal");
    await inPane(page, (c) => c.mprController.setDepthFromPatientPoint([23, 23, 12.5]));
    const ref = await inPane(page, (c) => JSON.parse(JSON.stringify(c.getActiveReference())));
    await inPane(page, (c) => c.setMprView(null));
    await page.keyboard.press("ArrowRight");
    await says(page, "Time 4/5");
    expect(await inPane(page, (c, r) => c.applyViewState(r), ref)).toBe(true);
    await says(page, "Time 3/5");
    await expect.poll(() => valueAt(page)).toBe(CURVE[2]);
  }
});

// ---- The curve of a region ----

const plot = (page) => bar(page).locator(".time-curve-plot");
const lines = (page) => plot(page).locator(".time-curve-line");
// The numbers that a screen reader gets: [time point][region].
const table = (page) => bar(page).locator(".time-curve-table").evaluate((el) => [...el.rows].slice(1).map((row) => [...row.cells].slice(1).map((cell) => Number(cell.textContent))));
// Adds an ellipse on the image that is shown, in the image's pixels.
const addRegion = (page, points) => inPane(page, (c, pts) => {
  const { sopInstanceUID } = c.getSelectedImageInstance();
  const overlay = c.measureOverlay;
  return overlay.store().add({ ...overlay._newRecord(overlay.ctx, "ellipse", pts), sopUid: sopInstanceUID }) && overlay.store().list().at(-1).id;
}, points);

for (const [name, files] of Object.entries(KINDS)) {
  test(`the curve of a region, ${name}`, async ({ page }, testInfo) => {
    const { CURVE } = await kit();
    await open(page, testInfo, await files(await kit()));
    await bar(page).locator(".time-curve-toggle").click();
    await expect(bar(page).locator(".time-curve-hint")).toContainText("Draw a region on the image");
    await bar(page).getByRole("button", { name: "Draw an ellipse" }).click();
    // Inside the bright square: columns and rows 8 to 15 of 32.
    const at = await inPane(page, (c) => {
      const box = c.$root.find(".viewport-area")[0].getBoundingClientRect();
      return [[9, 9], [15, 15]].map((p) => c.measureOverlay.ctx.projection.toScreen(p)).map(([x, y]) => [box.left + x, box.top + y]);
    });
    await page.mouse.move(...at[0]);
    await page.mouse.down();
    await page.mouse.move(...at[1], { steps: 3 });
    await page.mouse.up();
    await expect(lines(page)).toHaveCount(1);
    await expect.poll(() => table(page)).toEqual(CURVE.slice(0, 5).map((v) => [v]));
    await expect(bar(page).locator(".time-curve-item b")).toHaveText(String(CURVE[0]));
    // On another time point's image it is outlined, and is no measurement of that one.
    await expect(pane(page).locator(".time-regions polygon")).toHaveCount(0);
    await bar(page).locator(".time-next").click();
    await says(page, "Time 2/5");
    await expect(pane(page).locator(".time-regions polygon")).toHaveCount(1);
    await expect(bar(page).locator(".time-curve-item b")).toHaveText(String(CURVE[1]));
    expect(await inPane(page, (c) => c.measureOverlay.store().list().length)).toBe(1);
    // A press on the chart goes to the time point there.
    const box = await plot(page).boundingBox();
    await page.mouse.click(box.x + box.width - 25, box.y + 40);
    await says(page, "Time 5/5");
    await expect(bar(page).locator(".time-curve-tip")).toContainText(`1: ${CURVE[4]}`);
    // Another slice has regions of its own.
    await page.keyboard.press("ArrowDown");
    await expect(plot(page)).toBeHidden();
    await expect(pane(page).locator(".time-regions polygon")).toHaveCount(0);
    await page.keyboard.press("ArrowUp");
    await expect(lines(page)).toHaveCount(1);
    await enter(page, "axial");
    await expect(bar(page).locator(".time-curve")).toBeHidden();
    await expect(bar(page).locator(".time-curve-toggle")).toBeHidden();
  });
}

test("two regions: one is moved and one deleted, and each keeps its number", async ({ page }, testInfo) => {
  const { timeScan, CURVE } = await kit();
  await open(page, testInfo, timeScan());
  await bar(page).locator(".time-curve-toggle").click();
  const first = await addRegion(page, [[9, 9], [15, 15]]);
  const second = await addRegion(page, [[20, 20], [28, 28]]);
  await expect.poll(() => table(page)).toEqual(CURVE.slice(0, 5).map((v) => [v, 100]));
  await inPane(page, (c, id) => c.measureOverlay.store().update(id, { points: [[20, 9], [26, 15]] }), first);
  await expect.poll(() => table(page)).toEqual(CURVE.slice(0, 5).map(() => [100, 100]));
  await inPane(page, (c, id) => c.measureOverlay.store().remove(id), first);
  await expect(bar(page).locator(".time-curve-badge")).toHaveText(["2"]);
  await inPane(page, (c, id) => c.measureOverlay.store().remove(id), second);
  await expect(bar(page).locator(".time-curve-hint")).toBeVisible();
});

test("an image that can't be read leaves a gap, and the panel says so", async ({ page }, testInfo) => {
  const { timeScan, CURVE } = await kit();
  await open(page, testInfo, timeScan());
  await inPane(page, (c) => {
    const ask = c.source.wsRequest.bind(c.source);
    const { sop } = c.time.scan.image(2, 0);
    c.source.wsRequest = async (type, payload, ...rest) => {
      if (type === "studies.imageTexture" && payload.sopInstanceUID === sop) throw new Error("not there");
      return ask(type, payload, ...rest);
    };
  });
  await bar(page).locator(".time-curve-toggle").click();
  await addRegion(page, [[9, 9], [15, 15]]);
  await expect(bar(page).locator(".time-curve-note")).toHaveText("1 image could not be read");
  await expect.poll(() => table(page)).toEqual(CURVE.slice(0, 5).map((v, i) => [i === 2 ? NaN : v]));
  expect((await lines(page).getAttribute("d")).match(/M/g)).toHaveLength(2);
});

test("an image that is replaced: the curve has its new value, and nothing of the old one", async ({ page }, testInfo) => {
  const { timeScan, CURVE } = await kit();
  await open(page, testInfo, timeScan());
  await inPane(page, (c) => {
    const ask = c.source.wsRequest.bind(c.source);
    const [replaced, other] = [c.time.scan.image(2, 0).sop, c.time.scan.image(4, 0).sop];
    window.isReplaced = false;
    window.replaced = replaced;
    c.source.contentVersion = (_study, _series, sop) => (window.isReplaced && sop === replaced ? "2" : "");
    c.source.wsRequest = (type, payload, ...rest) =>
      ask(type, window.isReplaced && type === "studies.imageTexture" && payload.sopInstanceUID === replaced ? { ...payload, sopInstanceUID: other } : payload, ...rest);
  });
  await bar(page).locator(".time-curve-toggle").click();
  await addRegion(page, [[9, 9], [15, 15]]);
  await expect.poll(() => table(page)).toEqual(CURVE.slice(0, 5).map((v) => [v]));
  const left = await inPane(page, (c) => {
    window.isReplaced = true;
    DV.studyViews.list().find((v) => v.name === "the curves over time").replaced({ studyUid: c.studyEntry.studyInstanceUID, sops: new Set([window.replaced]), grid: DV.viewportGrid });
    return c.time.el.querySelector(".time-curve-table").rows.length;
  });
  expect(left).toBe(0);
  await expect.poll(() => table(page)).toEqual(CURVE.slice(0, 5).map((v, i) => [i === 2 ? CURVE[4] : v]));
});
