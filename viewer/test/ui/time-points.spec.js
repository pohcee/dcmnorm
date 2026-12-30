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
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

// The grey (0 to 255) of the canvas at a pixel of the image, as the pane draws it.
const greyAt = (page, [x, y]) => inPane(page, async (c, [x, y]) => {
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const from = c.mprController.gpuRenderer.canvas;
  const canvas = Object.assign(document.createElement("canvas"), { width: from.width, height: from.height });
  const ctx = canvas.getContext("2d");
  ctx.drawImage(from, 0, 0);
  const side = Math.min(from.width, from.height);
  const at = (v, size) => Math.round((size - side) / 2 + ((v + 0.5) / 32) * side);
  return ctx.getImageData(at(x, from.width), at(y, from.height), 1, 1).data[0];
}, [x, y]);
const grey = (value) => Math.round((value / 800) * 255);

// The drawing of each image: the bright square's grey, at rest (whatever is still loading may be drawn over it).
async function eachImage(page, files, value) {
  for (const { t, k, sop } of files) {
    await inPane(page, async (c, sop) => {
      const { imageIndex } = c.findSeriesAndImageIndexForSop(sop);
      c.selectedSeriesImageIndex = imageIndex;
      await c.renderCurrentSeriesImage();
    }, sop);
    expect(Math.abs((await greyAt(page, [11, 11])) - grey(value(t, k))), `time point ${t}, slice ${k}`).toBeLessThan(6);
  }
}
const ORDERS = { "time point after time point": {}, "slice after slice": { order: "slice" }, "diffusion directions": { modality: "MR", tags: (t) => ({ "00189087": { vr: "FD", bytes: new Uint8Array(Float64Array.of(500).buffer) }, "00189089": { vr: "FD", bytes: new Uint8Array(Float64Array.of(t, 1, 0).buffer) } }) } };

for (const [name, options] of Object.entries(ORDERS)) {
  test(`images at one position each show their own pixels, before and after MPR, and MPR is of one of them: ${name}`, async ({ page }, testInfo) => {
    const { timeScan, CURVE } = await kit();
    const files = timeScan(options);
    await open(page, testInfo, files);
    // What the pane loads for the whole series is there.
    await page.waitForFunction(() => DV.viewportGrid.controllers[0].mprController.gpuRenderer?.stackMeta || DV.viewportGrid.controllers[0].mprController.gpuRenderer?.volumeMeta);
    await eachImage(page, files, (t) => CURVE[t]);
    await inPane(page, async (c) => {
      await c.activateMpr("axial");
      for (let i = 0; i < 400 && !c.mprController.gpuMode; i += 1) await new Promise((r) => setTimeout(r, 25));
    });
    expect(await inPane(page, (c) => c.mprController.gpuRenderer.volumeMeta.depth)).toBe(6);
    // A scan over time: the time point that the pane showed, here the last. Else the first at each position.
    const of = name === "diffusion directions" ? 0 : files.at(-1).t;
    for (let k = 0; k < 6; k += 1) {
      const value = await inPane(page, (c, k) => {
        const { gpuRenderer: r } = c.mprController;
        const m = r.volumeMeta;
        return r.readVolumeFloats(k, 11, 11, 1, 1)[0] * m.rescaleSlope + m.effectiveIntercept;
      }, k);
      expect(value, `the volume's slice ${k}`).toBeCloseTo(CURVE[of], 0);
    }
    await inPane(page, (c) => c.mprController.deactivate());
    await eachImage(page, files.filter((_f, i) => i % 7 === 0), (t) => CURVE[t]);
  });
}

// Every slice its own grey, and a step within it: what is drawn between two slices, or shifted, is another one's.
const GREYS = [100, 700, 200, 600, 50, 750];
const STACKS = {
  "evenly spaced": { slices: 6, fromVolume: true },
  "a missing slice": { slices: 6, at: (_t, k) => [0, 0, 5 * (k + (k > 2 ? 1 : 0))] },
  "two phases, a third of a slice apart": { points: 2, slices: 3, at: (t, k) => [0, 0, 5 * k + 1.5 * t] },
  "two images a hundredth of a slice apart": { slices: 6, at: (_t, k) => [0, 0, k === 3 ? 10.05 : 5 * k] },
  "a tilted gantry": { slices: 6, at: (_t, k) => [0, 1.1 * k, 5 * k] },
};
for (const [name, { fromVolume = false, ...options }] of Object.entries(STACKS)) {
  test(`every image shows its own pixels and values: ${name}`, async ({ page }, testInfo) => {
    const { timeScan } = await kit();
    const slices = options.slices;
    const own = (t, k) => GREYS[(t * slices + k) % GREYS.length];
    const files = timeScan({ points: 1, tags: () => ({}), ...options, value: (t, k, _x, y) => (y < 16 ? own(t, k) : 400) });
    await open(page, testInfo, files);
    await page.waitForFunction(() => DV.viewportGrid.controllers[0].mprController.gpuRenderer?.stackMeta || DV.viewportGrid.controllers[0].mprController.gpuRenderer?.volumeMeta);
    await eachImage(page, files, own);
    for (const { t, k, sop } of files) {
      // The rows on each side of the step, and the value under the pointer there.
      const read = await inPane(page, async (c, sop) => {
        c.selectedSeriesImageIndex = c.findSeriesAndImageIndexForSop(sop).imageIndex;
        await c.renderCurrentSeriesImage();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const { left, top, width, height } = c.mprController.gpuRenderer.canvas.getBoundingClientRect();
        const side = Math.min(width, height);
        const at = (x, y) => DV.pxpProbeAtScreenPoint(c, left + (width - side) / 2 + ((x + 0.5) / 32) * side, top + (height - side) / 2 + ((y + 0.5) / 32) * side, "CT");
        return { values: [at(11, 5), at(11, 15), at(11, 16)], drawn: c.mprController.gpuRenderer._lastDraw.method };
      }, sop);
      expect(read, `time point ${t}, slice ${k}`).toEqual({ values: [`${own(t, k)} HU`, `${own(t, k)} HU`, "400 HU"], drawn: fromVolume ? "drawPlane" : "drawStackFrame" });
      expect(Math.abs((await greyAt(page, [11, 15])) - grey(own(t, k)))).toBeLessThan(6);
      expect(Math.abs((await greyAt(page, [11, 16])) - grey(400))).toBeLessThan(6);
    }
  });
}

test("the MPR button stays on the row in a window 1440 px wide, whatever the patient is called", async ({ page }, testInfo) => {
  const { timeScan } = await kit();
  await open(page, testInfo, timeScan({}));
  await page.evaluate(() => {
    DV.root.querySelector('[data-meta="name"] .meta-value').textContent = "SYNTHETIC-DOUBLE-NAME^WITH A LONG ONE^MIDDLE"; // eslint-disable-line no-undef
  });
  await expect(page.locator("#btn-toolbar-more")).toBeVisible();
  await expect(page.locator("#btn-tool-mpr-toggle")).toBeInViewport();
  await expect(page.locator("#btn-mpr-select")).not.toHaveAttribute("data-tb-over", /.*/);
});
