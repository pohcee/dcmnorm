// A grey multi-frame without a window: each frame is drawn in its own range, whichever texture it comes from (its own, a
// slab, the whole stack), as dcmnorm's renderer draws it. A volume has one window for all its slices.
const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

const FRAMES = 12;

// `slab`: frames per slab (0: the whole stack at once); `gpuMb`: the GPU's limit, so that only some slabs are held; `late`:
// how long each stack request takes, so that frames are first drawn from their own textures.
async function openLoop(page, testInfo, { slab = 0, gpuMb = null, late = 0, file }) {
  const path = testInfo.outputPath("loop.dcm");
  fs.writeFileSync(path, file);
  if (gpuMb) await page.addInitScript((mb) => localStorage.setItem("dv-gpu-max-stack-mb", String(mb)), gpuMb);
  await page.route("**/src/core/decode/wasm-source.js", async (route) => {
    const response = await route.fetch({ maxRetries: 3 });
    let body = await response.text();
    const swap = (from, to) => {
      expect(body).toContain(from);
      body = body.replace(from, to);
    };
    if (slab) {
      swap("this.stackSlabBytes = VC.DEFAULT_STACK_SLAB_TARGET_BYTES", `this.stackSlabBytes = ${slab * 2048}`);
      swap("this.stackSlabMinBytes = STACK_SLAB_MIN_STACK_BYTES", "this.stackSlabMinBytes = 1");
    }
    const stack = "async _stackFromFrames(entry, layers, { window, first }) {";
    swap(stack, `${stack} await new Promise((r) => setTimeout(r, ${late}));`);
    await route.fulfill({ response, body });
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [path]);
  await page.waitForFunction(() => typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.controllers[0]?._currentDisplayMode, null, { timeout: 30000 });
}

// What the middle of the pane shows for frame k, right after its render and `settle` ms later.
const middle = (page, k, settle = 0) =>
  page.evaluate(async ([k, settle]) => {
    const c = DV.viewportGrid.controllers[0];
    c.selectedFrameIndex = k;
    await c.renderCurrentSeriesImage();
    if (settle) await new Promise((r) => setTimeout(r, settle));
    await new Promise((r) => requestAnimationFrame(r));
    const canvas = c.getGpuCanvasElement();
    const o = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
    o.drawImage(canvas, canvas.width / 2, canvas.height / 2, 1, 1, 0, 0, 1, 1);
    return o.getImageData(0, 0, 1, 1).data[0];
  }, [k, settle]);

for (const [name, opts] of [["the whole stack", {}], ["slabs of 3", { slab: 3 }], ["slabs of 3, five layers held", { slab: 3, gpuMb: 0.02 }]]) {
  test(`a frame without a window has one brightness, however it was loaded: ${name}`, async ({ page }, testInfo) => {
    test.setTimeout(60000);
    const F = await import("../fixtures.mjs");
    const wasm = await F.loadWasm();
    const file = F.untaggedLoop(wasm, { frames: FRAMES }).bytes;
    const instance = new wasm.DicomInstance(file);
    // The square's grey in dcmnorm's own render of each frame.
    const own = Array.from({ length: FRAMES }, (_, k) => instance.renderFrameRgba({ frameIndex: k }).data[4 * (16 * 32 + 16)]);
    expect(new Set(own).size).toBe(FRAMES);
    await openLoop(page, testInfo, { ...opts, late: 250, file });
    const seen = own.map(() => new Set());
    let seed = 7;
    for (let i = 0; i < 100; i += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const k = (seed >> 16) % FRAMES;
      seen[k].add(await middle(page, k, [0, 0, 30, 300][(seed >> 24) % 4]));
    }
    expect(await page.evaluate(() => !!DV.viewportGrid.controllers[0].mprController.gpuRenderer.stackTexture)).toBe(true);
    seen.forEach((values, k) => {
      for (const value of values) expect(Math.abs(value - own[k]), `frame ${k + 1}: ${[...values]}, dcmnorm ${own[k]}`).toBeLessThanOrEqual(1);
    });
    // The reader's window is every frame's.
    await page.evaluate(() => DV.viewportGrid.controllers[0].updateWindowLevel(500, 1000));
    for (const k of [0, 5, 11]) expect(Math.abs((await middle(page, k, 30)) - 128)).toBeLessThanOrEqual(1);
  });
}

const ds = (tag, value) => ({ tag, vr: "DS", value });
// The frames whose window is special: of one value, of a range below 1, and of a file whose window is invalid.
for (const [name, loop] of [
  ["a blank frame", { blank: [0, 3] }],
  ["a blank frame of a MONOCHROME1 image", { blank: [0, 3], photometric: "MONOCHROME1" }],
  ["ranges from 0.1 to 0.16", { tags: [ds(0x00281052, "0"), ds(0x00281053, "0.0001")] }],
  ["ranges from 1 to 1.6", { tags: [ds(0x00281052, "-3"), ds(0x00281053, "0.001")] }],
  ["WindowWidth 0 in the file", { tags: [ds(0x00281050, "40"), ds(0x00281051, "0")] }],
]) {
  test(`each frame is drawn as dcmnorm renders it, from its own texture and from the stack: ${name}`, async ({ page }, testInfo) => {
    const F = await import("../fixtures.mjs");
    const wasm = await F.loadWasm();
    const file = F.untaggedLoop(wasm, { frames: 4, ...loop }).bytes;
    const instance = new wasm.DicomInstance(file);
    const own = [0, 1, 2, 3].map((k) => instance.renderFrameRgba({ frameIndex: k }).data[4 * (16 * 32 + 16)]);
    await openLoop(page, testInfo, { late: 5000, file }); // longer than a slow machine needs to draw the four frames alone
    const stacked = () => page.evaluate(() => !!DV.viewportGrid.controllers[0].mprController.gpuRenderer.stackTexture);
    const seen = async () => {
      const out = [];
      for (const k of [0, 1, 2, 3]) out.push(await middle(page, k, 100));
      return out;
    };
    const alone = await seen();
    expect(await stacked()).toBe(false);
    if (name === "ranges from 0.1 to 0.16") await expect(page.locator(".hud-windowlevel").first()).toHaveText("WL 0.08 / WW 0.16");
    await expect.poll(stacked, { timeout: 20000 }).toBe(true);
    for (const shown of [alone, await seen()]) shown.forEach((value, k) => expect(Math.abs(value - own[k]), `frame ${k + 1}: ${shown}, dcmnorm ${own}`).toBeLessThanOrEqual(1));
  });
}

test("a stack that lands while another frame is selected draws that frame in its own window", async ({ page }, testInfo) => {
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  await openLoop(page, testInfo, { late: 600, file: F.untaggedLoop(wasm, { frames: FRAMES }).bytes });
  // Frame 6 is selected while the stack is waited for, and not rendered yet: the last draw was frame 1's.
  const drawn = await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    const r = c.mprController.ensureGpuRenderer();
    const draws = [];
    const uploaded = r.whenStackLayerUploaded.bind(r);
    r.whenStackLayerUploaded = async (layer) => {
      await uploaded(layer);
      c.selectedFrameIndex = 5;
      return uploaded(5);
    };
    const draw = r.drawStackFrame.bind(r);
    r.drawStackFrame = (p) => (draws.push([p.layer, p.windowCenter, p.windowWidth]), draw(p));
    for (let i = 0; i < 100 && !draws.length; i += 1) await new Promise((done) => setTimeout(done, 50));
    return draws[0];
  });
  expect(drawn).toEqual([5, 1000.5, 2001]);
});

test("a volume has one window for all its slices, whichever frame was shown when it was opened", async ({ page }, testInfo) => {
  test.setTimeout(60000);
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  const frames = 24;
  const file = F.enhancedVolume(wasm, { frames, rows: 48, cols: 48 }).bytes;
  await openLoop(page, testInfo, { file });
  expect(await page.evaluate(() => DV.viewportGrid.controllers[0].isMprAvailable())).toBe(true);
  const planes = [];
  const shown = [];
  for (const k of [0, 12, 23]) {
    await middle(page, k, 100);
    const state = await page.evaluate(async () => {
      const c = DV.viewportGrid.controllers[0];
      const own = [c.currentWindowCenter, c.currentWindowWidth];
      const m = c.mprController;
      const taken = [];
      for (const view of ["coronal", "3d"]) {
        await c.activateMpr(view);
        for (let i = 0; i < 200 && !m.gpuMode; i += 1) await new Promise((r) => setTimeout(r, 25));
        const r = m.gpuRenderer;
        const last = r._lastDraw;
        const meta = r.volumeMeta;
        // Two slices far apart: the same window.
        if (view === "coronal") {
          for (const d of [-8, 8]) {
            m.origin = m.origin.map((v, i) => v + (i === 1 ? d : 0));
            m._drawGpuPlane();
            taken.push([r._lastDraw.method, r._lastDraw.params.windowCenter, r._lastDraw.params.windowWidth]);
          }
          taken.push(["hud", c.currentWindowCenter, c.currentWindowWidth]);
        } else {
          taken.push([last.method, last.params.windowCenter, last.params.windowWidth]);
        }
        taken.push(["volume", meta.defaultWindowCenter, meta.defaultWindowWidth]);
        m.deactivate();
      }
      return { own, taken };
    });
    shown.push(state.own);
    planes.push(state.taken);
  }
  // The frames' own windows differ, the volume's does not.
  expect(new Set(shown.map(String)).size).toBe(3);
  const [, center, width] = planes[0][3];
  for (const taken of planes) {
    expect(taken.slice(0, 3)).toEqual([["drawPlane", center, width], ["drawPlane", center, width], ["hud", center, width]]);
    expect(taken[4]).toEqual(planes[0][4]);
  }
  // A window that the reader set goes with the pane.
  const set = await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    await c.updateWindowLevel(100, 300);
    await c.activateMpr("coronal");
    return [c.mprController.windowCenter, c.mprController.windowWidth];
  });
  expect(set).toEqual([100, 300]);
});
