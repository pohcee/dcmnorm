const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

// The numbers of a region on an image are those of the image's own stored values, however the image is drawn: here slices of a
// volume that is on the GPU, which holds them rounded, in one series as Hounsfield units and in another one with a rescale of each
// image's own. Each slice's numbers are its own: every slice has others.

const SIZE = 40;
const SLICES = 16;
const REGION = [[6, 8], [17, 21]]; // pixels 6 to 16 and 8 to 20
// Past 2048, where the volume's half floats are 2 apart, an odd value in each pixel.
const stored = (k, x, y) => (3001 + 2 * ((x * 7 + y * 13 + k * 31) % 400) - (x % 3 === 0 ? 2600 : 0)) | 0;
const SERIES = {
  "a Hounsfield CT": { modality: "CT", slope: () => 1, intercept: () => -1024, type: "HU" },
  "a rescale of each image's own": { modality: "PT", slope: (k) => 0.37 + 0.011 * k, intercept: () => 0 },
  "a rescale of each image's own, with an intercept": { modality: "CT", slope: (k) => 1 + 0.25 * (k % 3), intercept: (k) => -1000 - k },
};

function expected({ slope, intercept }, k) {
  const values = [];
  for (let y = REGION[0][1]; y < REGION[1][1]; y += 1) for (let x = REGION[0][0]; x < REGION[1][0]; x += 1) values.push(stored(k, x, y) * slope(k) + intercept(k));
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const sd = Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (values.length - 1));
  return { n: values.length, mean, sd, min: Math.min(...values), max: Math.max(...values) };
}

async function write(testInfo, { modality, slope, intercept, type }) {
  const { part10, uid } = await import("../../src/testing/synthetic.js");
  const text = (vr, ...Value) => ({ vr, Value: Value.map(String) });
  return Array.from({ length: SLICES }, (_, k) => {
    const pixels = new Int16Array(SIZE * SIZE);
    for (let y = 0; y < SIZE; y += 1) for (let x = 0; x < SIZE; x += 1) pixels[y * SIZE + x] = stored(k, x, y);
    const file = testInfo.outputPath(`${k}.dcm`);
    fs.writeFileSync(file, part10({
      "00080016": text("UI", "1.2.840.10008.5.1.4.1.1.2"), "00080018": text("UI", uid(77, 1, k + 1)), "00080020": text("DA", "20261201"), "00080060": text("CS", modality),
      "00100010": text("PN", "SYNTHETIC^REGION"), "00100020": text("LO", "SYN-REGION"), "0020000D": text("UI", uid(77)), "0020000E": text("UI", uid(77, 1)),
      "00200011": text("IS", 1), "00200013": text("IS", k + 1), "00200032": text("DS", 0, 0, 3 * k), "00200037": text("DS", 1, 0, 0, 0, 1, 0), "00200052": text("UI", uid(77, 9)),
      "00280002": { vr: "US", Value: [1] }, "00280004": text("CS", "MONOCHROME2"), "00280010": { vr: "US", Value: [SIZE] }, "00280011": { vr: "US", Value: [SIZE] },
      "00280030": text("DS", 1, 1), "00280100": { vr: "US", Value: [16] }, "00280101": { vr: "US", Value: [16] }, "00280102": { vr: "US", Value: [15] }, "00280103": { vr: "US", Value: [1] },
      "00281052": text("DS", intercept(k)), "00281053": text("DS", slope(k).toFixed(4)), ...(type ? { "00281054": text("LO", type) } : {}),
      "7FE00010": { vr: "OW", bytes: new Uint8Array(pixels.buffer) },
    }));
    return file;
  });
}

const inPane = (page, fn, arg) => page.evaluate(`(${fn})(DV.viewportGrid.controllers[0], ${JSON.stringify(arg)})`);
const go = async (page, k) => {
  await inPane(page, async (c, at) => {
    c.selectedSeriesImageIndex = at;
    await c.renderCurrentSeriesImage();
  }, k);
};
// A region on the image that is shown -> its id.
const draw = (page) => inPane(page, (c, points) => {
  const image = c.getSelectedImageInstance();
  const metadata = DV.findInstanceMetadataInStudy(c.studyEntry.metadata, image.seriesInstanceUID, image.sopInstanceUID);
  const { id } = DV.studyStore.getMeasurementStore().add({
    type: "rect", space: "image", studyUid: c.studyEntry.studyInstanceUID, seriesUid: image.seriesInstanceUID, sopUid: image.sopInstanceUID, sopClass: image.sopClassUID,
    frameIndex: 0, frameCount: 1, modality: metadata.Modality, points, cal: DVMeasurements.resolveCalibration(metadata), stats: null, statsState: null,
  });
  c._renderMeasurements();
  return id;
}, REGION);
const record = (page, id) => page.evaluate((one) => {
  const { stats, statsState } = DV.studyStore.getMeasurementStore().get(one);
  return { stats, statsState };
}, id);
// The series' volume on the GPU, as after a look at a plane, and the pane back on its slices.
async function withVolume(page) {
  await inPane(page, async (c) => {
    await c.activateMpr("coronal");
    for (let i = 0; i < 400 && !c.mprController.gpuMode; i += 1) await new Promise((r) => setTimeout(r, 25));
    c.mprController.deactivate();
  });
}
const drawnFrom = (page) => inPane(page, (c) => c.mprController.gpuRenderer._lastDraw.method);

for (const [name, series] of Object.entries(SERIES)) {
  test(`of a slice that is drawn from the volume: its own stored values, ${name}`, async ({ page }, testInfo) => {
    const exact = { ...series, slope: (k) => Number(series.slope(k).toFixed(4)) };
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await openFiles(page, await write(testInfo, exact));
    await expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    await withVolume(page);
    const ids = {};
    for (const k of [3, 4, 11]) {
      await go(page, k);
      expect(await drawnFrom(page)).toBe("drawPlane");
      ids[k] = await draw(page);
    }
    for (const k of [11, 4, 3]) {
      await go(page, k);
      await expect.poll(async () => (await record(page, ids[k])).statsState, { message: `slice ${k}` }).toBe("ok");
      const { stats } = await record(page, ids[k]);
      const want = expected(exact, k);
      expect(stats.n).toBe(want.n);
      for (const what of ["mean", "sd", "min", "max"]) expect(stats[what], `${what} of slice ${k}`).toBeCloseTo(want[what], 3);
      expect(stats.approximate).toBe(false);
      await expect(page.locator("#viewport-grid .viewport-pane").first()).toContainText(/Mean/);
      expect(await drawnFrom(page), "the picture is still the volume's").toBe("drawPlane");
    }
  });
}

test("values that can't be had are said to be missing, and are there once the image is shown again", async ({ page }, testInfo) => {
  const series = SERIES["a Hounsfield CT"];
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, await write(testInfo, series));
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await withVolume(page);
  await go(page, 5);
  await inPane(page, (c) => {
    c._load = c._loadGpuFrameTexture;
    c._loadGpuFrameTexture = async () => { throw new Error("not now"); };
  });
  const id = await draw(page);
  await expect.poll(async () => (await record(page, id)).statsState).toBe("unavailable");
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toContainText("No pixel statistics");
  await inPane(page, (c) => { c._loadGpuFrameTexture = c._load; });
  await go(page, 6);
  await go(page, 5);
  await expect.poll(async () => (await record(page, id)).statsState).toBe("ok");
  expect((await record(page, id)).stats.mean).toBeCloseTo(expected(series, 5).mean, 3);
});

// Opened, the volume on the GPU, slice `k` shown and a region on it whose numbers are there -> the region's id.
async function counted(page, testInfo, series, k) {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, await write(testInfo, series));
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await withVolume(page);
  await go(page, k);
  const id = await draw(page);
  await expect.poll(async () => (await record(page, id)).statsState).toBe("ok");
  return id;
}
// The region moved by nothing: its numbers are worked out again.
const again = (page, id) => inPane(page, (c, one) => {
  const store = DV.studyStore.getMeasurementStore();
  store.update(one, { geom: (store.get(one).geom || 0) + 1, stats: null, statsSig: null, statsState: null });
  c._renderMeasurements();
}, id);
// A stack of the series resident with loss (or made smaller): what the probe reads is that stack's layer.
const lossyStack = (page) => inPane(page, (c) => {
  const resolve = c._resolveGpuProbeSource.bind(c);
  c._resolveGpuProbeSource = () => {
    const renderer = c.mprController.gpuRenderer;
    const meta = { ...(renderer.frameMeta || {}), lossless: false };
    return c.mprController.active ? resolve() : { kind: "stack", renderer, meta, layer: 0 };
  };
});

test("an image whose stack is resident with loss: its own values, once loaded, every time they are worked out", async ({ page }, testInfo) => {
  const series = SERIES["a Hounsfield CT"];
  const id = await counted(page, testInfo, series, 7);
  await lossyStack(page);
  for (let i = 0; i < 2; i += 1) {
    await again(page, id);
    await expect.poll(async () => (await record(page, id)).statsState).toBe("ok");
    const { stats } = await record(page, id);
    expect(stats.mean).toBeCloseTo(expected(series, 7).mean, 3);
    expect(stats.approximate).toBe(false);
  }
});

test("an image whose own texture left the frame slot while it is shown: loaded again", async ({ page }, testInfo) => {
  const series = SERIES["a Hounsfield CT"];
  const id = await counted(page, testInfo, series, 9);
  await inPane(page, (c) => { c._gpuFrameTextureKey = null; });
  await again(page, id);
  await expect.poll(async () => (await record(page, id)).statsState).toBe("ok");
  expect((await record(page, id)).stats.mean).toBeCloseTo(expected(series, 9).mean, 3);
});

test("values that can't be had give no numbers, never those of a stack resident with loss", async ({ page }, testInfo) => {
  const series = SERIES["a Hounsfield CT"];
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, await write(testInfo, series));
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await withVolume(page);
  await go(page, 5);
  await lossyStack(page);
  await inPane(page, (c) => {
    c._loadGpuFrameTexture = async () => { throw new Error("not now"); };
    c.mprController.gpuRenderer.readRegion = () => { throw new Error("a lossy stack is never read for a region"); };
  });
  const id = await draw(page);
  await expect.poll(async () => (await record(page, id)).statsState).toBe("unavailable");
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toContainText("No pixel statistics");
});
