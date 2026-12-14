const { test, expect } = require("./fixtures");

// The shared tile-drawing layer (src/viewer/tile-layer.js) in the real page: a pane cloned from the page's own
// #viewport-pane-template, its .viewer-tile-canvas drawn through the window's shared WebGL2 context, and the pixels read
// back from that canvas. One colour (rgb8) texture, one gray int16 texture (R16UI after the +32768 rebias) under a window,
// one solid fill, one clipped fill and the background.
test("GpuTileLayer draws colour, windowed gray and fill quads into the pane's tile canvas", async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  const out = await page.evaluate(() => {
    const pane = document.getElementById("viewport-pane-template").content.cloneNode(true);
    const holder = document.createElement("div");
    holder.appendChild(pane);
    document.body.appendChild(holder);
    const canvas = holder.querySelector(".viewer-tile-canvas");
    canvas.classList.remove("hidden");
    canvas.width = 64;
    canvas.height = 32;
    const { GpuTileLayer, quadMatrix } = DVTileLayer;
    const layer = new GpuTileLayer(canvas);
    const colour = new Uint8Array(2 * 2 * 3);
    for (let i = 0; i < 4; i++) colour.set([200, 40, 10], i * 3);
    layer.upload("colour", { texture: { width: 2, height: 2, sampleFormat: "rgb8", compression: "none" }, dataBytes: colour });
    const gray = new Uint8Array(new Int16Array([-50, -50, -50, -50]).buffer);
    const graySource = { texture: { width: 2, height: 2, sampleFormat: "int16", compression: "none", rescaleSlope: 1, rescaleIntercept: 0 }, dataBytes: gray };
    const grayBefore = Array.from(gray);
    const grayBytes = layer.upload("gray", graySource);
    const view = { centerX: 32, centerY: 16, scale: 1, rotation: 0, flipH: false, flipV: false, canvasWidth: 64, canvasHeight: 32 };
    const quads = [
      { key: "colour", matrix: quadMatrix({ x: 0, y: 0, w: 16, h: 16 }, view), uv: [1, 1] },
      { key: "gray", matrix: quadMatrix({ x: 16, y: 0, w: 16, h: 16 }, view), uv: [1, 1] },
      { fill: [0, 255, 0], matrix: quadMatrix({ x: 32, y: 0, w: 16, h: 16 }, view), uv: [1, 1] },
      { fill: [255, 0, 0], matrix: quadMatrix({ x: 48, y: 0, w: 16, h: 32 }, view), uv: [1, 1], clip: [48, 16, 16, 16] },
      { key: "not-uploaded", matrix: quadMatrix({ x: 0, y: 16, w: 16, h: 16 }, view), uv: [1, 1] },
    ];
    const ctx = canvas.getContext("2d");
    const at = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3));
    const sample = () => ({ colour: at(8, 8), gray: at(24, 8), fill: at(40, 8), clippedAway: at(56, 8), clipped: at(56, 24), background: at(8, 24) });
    const drawn = layer.draw({ quads, windowCenter: 0, windowWidth: 201, invert: false, background: [0, 0, 255] });
    const first = sample();
    layer.draw({ quads, windowCenter: 0, windowWidth: 201, invert: true, background: [0, 0, 255] });
    const inverted = sample();
    // Evicted and uploaded again from the same bytes: drawn the same (the caller's bytes were never rebiased in place).
    layer.release("gray");
    layer.upload("gray", graySource);
    layer.draw({ quads, windowCenter: 0, windowWidth: 201, invert: false, background: [0, 0, 255] });
    const again = sample();
    const bytesUntouched = Array.from(gray).every((b, i) => b === grayBefore[i]);
    layer.dispose();
    return { drawn, grayBytes, first, inverted, again, bytesUntouched, shared: !!GpuSharedContext.existingFor(canvas) };
  });
  expect(out.drawn).toBe(true);
  expect(out.shared).toBe(true);
  expect(out.grayBytes).toBe(2 * 2 * 2);
  expect(out.bytesUntouched).toBe(true);
  const near = (actual, expected) => actual.every((v, i) => Math.abs(v - expected[i]) <= 2);
  // -50 under window 0/201: (-50 - (0 - 0.5)) / 200 + 0.5 = 0.2525 -> 64.
  const grayValue = Math.round(0.2525 * 255);
  expect(near(out.first.colour, [200, 40, 10]), `colour ${out.first.colour}`).toBe(true);
  expect(near(out.first.gray, [grayValue, grayValue, grayValue]), `gray ${out.first.gray}`).toBe(true);
  expect(out.first.fill).toEqual([0, 255, 0]);
  expect(out.first.clippedAway).toEqual([0, 0, 255]);
  expect(out.first.clipped).toEqual([255, 0, 0]);
  expect(out.first.background).toEqual([0, 0, 255]);
  expect(near(out.inverted.gray, [255 - grayValue, 255 - grayValue, 255 - grayValue]), `inverted ${out.inverted.gray}`).toBe(true);
  expect(near(out.inverted.colour, [200, 40, 10]), "colour is not inverted").toBe(true);
  expect(out.again).toEqual(out.first);
});
