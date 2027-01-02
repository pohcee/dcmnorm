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
  await says(page, "Image 1/6");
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

// 3D is drawn as during a drag here: without a GPU a full picture takes the page up to a second, and a click of the test waits for
// several of them.
const enter = async (page, view) => {
  await inPane(page, (c, v) => {
    const { mprController: m } = c;
    const draw = m._volumeDraw;
    m._volumeDraw = function () { return draw.call(this, true); };
    c.setMprView(v);
  }, view);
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
    await expect(bar(page).locator(".time-play")).toHaveAttribute("title", "Play through time");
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

// c.seenVolumes: "t" of each volume that the pane took from now on; c.uploads: how many were made.
const noteVolumes = (page) => inPane(page, (c) => {
  c.seenVolumes = [];
  c.uploads = 0;
  const { mprController: m } = c;
  const apply = m._applyGpuVolumeTexture;
  m._applyGpuVolumeTexture = async function (...a) {
    const meta = await apply.apply(this, a);
    if (meta) c.seenVolumes.push(c.time.place().t);
    return meta;
  };
  const upload = DV.GpuVolumeRenderer.prototype._uploadVolumeTexture;
  DV.GpuVolumeRenderer.prototype._uploadVolumeTexture = function (...a) {
    c.uploads += 1;
    return upload.apply(this, a);
  };
});
const seenVolumes = (page) => inPane(page, (c) => c.seenVolumes);
const textures = (page) => inPane(page, (c) => c.mprController.gpuRenderer._registry.stats().keys.filter((key) => key.includes("/volume")).length);
// Each one after the one before, none left out.
const inTurn = (seen, count) => seen.every((t, i) => i === 0 || t === (seen[i - 1] + 1) % count);

for (const [name, files] of Object.entries(KINDS)) {
  for (const view of ["coronal", "3d"]) {
    test(`${view} plays through time with every volume held on the GPU, ${name}`, async ({ page }, testInfo) => {
      await open(page, testInfo, await files(await kit()));
      await enter(page, view);
      if (view === "coronal") await inPane(page, (c) => c.mprController.setDepthFromPatientPoint([23, 23, 12.5]));
      const at = () => inPane(page, ({ mprController: { origin, rowDir, colDir, spacingMm, currentView, windowWidth } }) => ({ origin, rowDir, colDir, spacingMm, currentView, windowWidth }));
      const before = await at();
      await noteVolumes(page);
      await inPane(page, (c) => { c.playbackFps = 20; });
      await bar(page).locator(".time-play").click();
      await expect(bar(page).locator(".time-play")).toHaveAttribute("title", "Stop");
      await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(11);
      const seen = await seenVolumes(page);
      expect(inTurn(seen, 5)).toBe(true);
      // Each is uploaded once, however often it is shown, and the reader's view is as it was.
      expect(await inPane(page, (c) => c.uploads)).toBeLessThanOrEqual(5);
      expect(await textures(page)).toBe(5);
      expect(await at()).toEqual(before);
      await bar(page).locator(".time-play").click();
      await expect(bar(page).locator(".time-play")).toHaveAttribute("title", "Play through time");
      if (view === "coronal") {
        const { CURVE } = await kit();
        const { t } = await inPane(page, (c) => c.time.place());
        await expect.poll(() => valueAt(page)).toBe(CURVE[t]);
      }
      // They go when the pane leaves MPR and 3D.
      await inPane(page, (c) => c.exitMpr());
      expect(await inPane(page, (c) => c.time.volumes._held.size)).toBe(0);
      // What is left is what each pane draws from.
      expect(await textures(page)).toBeLessThanOrEqual(await page.evaluate(() => DV.viewportGrid.controllers.length));
    });
  }
}

test("volumes that don't fit together make room for the next one, and every time point is shown", async ({ page }, testInfo) => {
  const { timeScan, SIZE } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  await noteVolumes(page);
  await inPane(page, (c, limit) => {
    DV.TimeVolumes.limit = limit;
    c.playbackFps = 20;
    c.most = 0;
    const load = c.time.volumes._load;
    c.time.volumes._load = async function (...a) {
      await load.apply(this, a);
      c.most = Math.max(c.most, c.mprController.gpuRenderer._registry.stats().keys.filter((key) => key.includes("/volume")).length);
    };
  }, SIZE * SIZE * 6 * 2 * 3);
  await bar(page).locator(".time-play").click();
  await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(11);
  expect(inTurn(await seenVolumes(page), 5)).toBe(true);
  expect(await inPane(page, (c) => c.most)).toBeLessThanOrEqual(3);
  // No room at all: the one that is shown and the next.
  await inPane(page, (c) => { DV.TimeVolumes.limit = 0; c.seenVolumes = []; });
  await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(6);
  expect(inTurn(await seenVolumes(page), 5)).toBe(true);
});

test("a window that nobody gave stays while the volume plays", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan({ modality: "MR" }));
  await enter(page, "3d");
  await noteVolumes(page);
  await inPane(page, (c) => {
    // As of MR without a window in its files: each volume has one of its own.
    const upload = DV.GpuVolumeRenderer.prototype._uploadVolumeTexture;
    let n = 0;
    DV.GpuVolumeRenderer.prototype._uploadVolumeTexture = async function (...a) {
      const meta = await upload.apply(this, a);
      return Object.assign(meta, { defaultWindowCenter: 1000 + 10 * n++ });
    };
    c.mprController.windowGiven = false;
    c.playbackFps = 20;
  });
  const center = () => inPane(page, (c) => c.mprController.windowCenter);
  const before = await center();
  await bar(page).locator(".time-play").click();
  await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(5);
  expect(await center()).toBe(before);
});

for (const [name, files] of Object.entries(KINDS)) {
  if (name === "one enhanced object") continue;
  test(`more of the study comes while its volume is stepped and played: the pane stays at its time point, ${name}`, async ({ page }, testInfo) => {
    await open(page, testInfo, await files(await kit()));
    await enter(page, "coronal");
    // What the grid does with each pane when the study's metadata was read again (reindexStudySeries).
    const arrive = () => inPane(page, (c) => { c.followShownImage(); return c.time.place().t; });
    await bar(page).locator(".time-next").click();
    await bar(page).locator(".time-next").click();
    await says(page, "Time 3/5");
    expect(await arrive()).toBe(2);
    await noteVolumes(page);
    await inPane(page, (c) => {
      c.playbackFps = 20;
      c.comes = setInterval(() => c.followShownImage(), 30);
    });
    await bar(page).locator(".time-play").click();
    await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(11);
    expect(inTurn(await seenVolumes(page), 5)).toBe(true);
    await inPane(page, (c) => clearInterval(c.comes));
  });
}

test("playing asks for a volume that is neither there nor on its way", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  await noteVolumes(page);
  await inPane(page, (c) => { c.playbackFps = 20; });
  await bar(page).locator(".time-play").click();
  await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(5);
  // Another time point is chosen without a word to MPR.
  await expect.poll(() => inPane(page, (c) => {
    const { mprController: m, time } = c;
    if (m.timePointState() !== "shown") return false;
    const { scan } = time;
    c.selectedSeriesImageIndex = scan.image((time.place().t + 2) % 5, 0).imageIndex;
    c.seenVolumes = [];
    return m.timePointState() === "loading";
  })).toBe(true);
  await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(5);
});

test("playing waits for the first volume, and stops where there is none", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  // As over a server's plane whose volume didn't come.
  await inPane(page, (c) => {
    const m = c.mprController;
    m.gpuMode = false;
    m._loadGpuVolume = () => new Promise((resolve, reject) => { window.fail = () => reject(new Error("not there")); });
  });
  await bar(page).locator(".time-play").click();
  await expect(pane(page)).toHaveAttribute("data-buffering", "");
  await page.evaluate(() => window.fail());
  await expect(bar(page).locator(".time-play")).toHaveAttribute("title", "Play through time");
  await expect(page.locator("#status-text")).toHaveText("1/5 could not be loaded");
});

test("the frames of one image over time keep the bar's play button", async ({ page }, testInfo) => {
  const { enhancedTimeScan } = await kit();
  await open(page, testInfo, [enhancedTimeScan({ slices: 1 })].flat());
  await expect(bar(page).locator(".time-play")).toBeVisible();
});

test("volumes that are on their way count as well", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  const [before, during, after] = await inPane(page, async (c) => {
    const { volumes } = c.time;
    const used = () => DV.TimeVolumes.usedBytes(volumes._registry) / volumes._size();
    const { fetchVolume } = c.mprController;
    let during;
    const before = used();
    c.mprController.fetchVolume = function (...a) { during = used(); return fetchVolume.apply(this, a); };
    await volumes._load(1, volumes._run);
    return [before, during, used()];
  });
  expect([during - before, after - before]).toEqual([1, 1]);
});

test("the GPU loses its context while the volume plays: half as many are held, and it plays on", async ({ page }, testInfo) => {
  const { timeScan, SIZE } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  await noteVolumes(page);
  await inPane(page, (c) => { c.playbackFps = 20; });
  await bar(page).locator(".time-play").click();
  await expect.poll(() => inPane(page, (c) => c.time.volumes._held.size)).toBe(5);
  await inPane(page, async (c) => {
    const lose = c.mprController.gpuRenderer.gl.getExtension("WEBGL_lose_context");
    lose.loseContext();
    await new Promise((resolve) => setTimeout(resolve, 300));
    c.seenVolumes = [];
    lose.restoreContext();
  });
  expect(await inPane(page, () => DV.TimeVolumes.limit)).toBe(Math.floor(5 * SIZE * SIZE * 6));
  await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(8);
  expect(await inPane(page, (c) => !!c.playbackTimer)).toBe(true);
});

test("volumes of another window count too", async ({ page }, testInfo) => {
  const { timeScan, SIZE } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  const used = await inPane(page, (c, size) => {
    const { _registry: own } = c.mprController.gpuRenderer;
    const other = { gpuRenderer: { _registry: { bytesOf: () => 7 * size } } };
    DV.MprController._live.add(other);
    const sum = DV.TimeVolumes.usedBytes(own) - own.bytesOf("volume");
    DV.MprController._live.delete(other);
    return sum / size;
  }, SIZE * SIZE * 12);
  expect(used).toBe(7);
});

// A host makes way while a cine plays ("playback"): each end of it has to be told, or it waits for ever.
const ENDS = {
  "it is stopped": (page) => bar(page).locator(".time-play").click(),
  "the pane leaves MPR": (page) => inPane(page, (c) => c.exitMpr()),
  "the reader steps": (page) => bar(page).locator(".time-previous").click(),
  "the reader steps back at the first time point": (page) => inPane(page, (c) => {
    c.time.goTo(0, c.time.place().k);
    c.time.update();
    c.time.el.querySelector(".time-previous").click();
  }),
  "no other time point can be had": (page) => inPane(page, (c) => { for (let t = 0; t < 5; t += 1) c.time.volumes.failed.add(t); }),
  "the pane gets another series": (page) => inPane(page, (c) => { c.clearViewport(); }),
  "the pane closes": (page) => inPane(page, (c) => c.destroy()),
  "the viewer closes": (page) => page.evaluate(() => DcmnormViewer.session.close()),
};
for (const view of ["coronal", "3d"]) {
  for (const [name, end] of Object.entries(ENDS)) {
    test(`${view} plays: a host is told of the end, and nothing stays held, when ${name}`, async ({ page }, testInfo) => {
      const { timeScan } = await kit();
      await open(page, testInfo, timeScan());
      await enter(page, view);
      await page.evaluate(() => {
        window.told = [];
        window.volumes = DV.viewportGrid.controllers[0].time.volumes;
        DcmnormViewer.session.on("playback", (detail) => window.told.push(detail));
      });
      await bar(page).locator(".time-play").click();
      await expect.poll(() => page.evaluate(() => window.told.at(-1)?.playing)).toBe(true);
      await expect.poll(() => page.evaluate(() => window.volumes._held.size)).toBeGreaterThan(1);
      await end(page);
      await expect.poll(() => page.evaluate(() => { const { playing, started, panes, buffering } = window.told.at(-1); return { playing, started, panes, buffering }; }))
        .toEqual({ playing: false, started: false, panes: 0, buffering: false });
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => window.told.at(-1).playing)).toBe(false);
      const stays = ["it is stopped", "the reader steps", "the reader steps back at the first time point", "no other time point can be had"].includes(name);
      if (!stays) expect(await page.evaluate(() => window.volumes._held.size)).toBe(0);
    });
  }
}

test("playing in MPR passes over a time point that has no volume", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  await noteVolumes(page);
  await inPane(page, (c) => {
    c.playbackFps = 20;
    const fetchVolume = c.mprController.fetchVolume;
    const sop = c.time.scan.image(2, 0).sop;
    c.mprController.fetchVolume = function (series, slices, options) {
      return slices[0].sop === sop ? Promise.reject(new Error("not there")) : fetchVolume.call(this, series, slices, options);
    };
  });
  await bar(page).locator(".time-play").click();
  await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(8);
  const seen = await seenVolumes(page);
  expect(seen).not.toContain(2);
  expect(new Set(seen)).toEqual(new Set([0, 1, 3, 4]));
  // It can be had after all: it takes its place while the others play on.
  await inPane(page, (c) => {
    delete c.mprController.fetchVolume;
    DV.TimeVolumes.RETRY_MS = 0;
    c.seenVolumes = [];
  });
  await expect.poll(async () => (await seenVolumes(page)).includes(2), { timeout: 20000 }).toBe(true);
});

test("a time point that the pane could not take, and one that failed before the GPU was lost, come back to the cine", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  await noteVolumes(page);
  await inPane(page, (c) => {
    DV.TimeVolumes.RETRY_MS = 300;
    c.playbackFps = 20;
  });
  await bar(page).locator(".time-play").click();
  await expect.poll(() => inPane(page, (c) => c.time.volumes._held.size)).toBe(5);
  await inPane(page, (c) => {
    c.time.volumes.passOver(2);
    c.seenVolumes = [];
  });
  await expect.poll(async () => (await seenVolumes(page)).includes(2), { timeout: 20000 }).toBe(true);
  expect(await inPane(page, (c) => {
    c.time.volumes.passOver(3);
    c.time.volumes.release();
    c.seenVolumes = [];
    return c.time.volumes.failed.size;
  })).toBe(0);
  await expect.poll(async () => (await seenVolumes(page)).includes(3), { timeout: 20000 }).toBe(true);
});

test("a prefetch that is called off takes no time point from the cine", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan());
  await enter(page, "coronal");
  await noteVolumes(page);
  await inPane(page, (c) => {
    c.playbackFps = 20;
    const fetchVolume = c.mprController.fetchVolume;
    const cancelled = new Set();
    c.mprController.fetchVolume = function (series, slices, options) {
      const { sop } = slices[0];
      if (cancelled.has(sop)) return fetchVolume.call(this, series, slices, options);
      cancelled.add(sop);
      return Promise.reject(Object.assign(new Error("cancelled"), { code: "CANCELLED" }));
    };
  });
  await bar(page).locator(".time-play").click();
  await expect.poll(async () => (await seenVolumes(page)).length, { timeout: 20000 }).toBeGreaterThan(8);
  expect(inTurn(await seenVolumes(page), 5)).toBe(true);
});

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
