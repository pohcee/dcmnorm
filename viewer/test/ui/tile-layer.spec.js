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
    return { drawn, grayBytes, first, inverted, again, bytesUntouched, shared: !!DV.GpuSharedContext.existingFor(canvas) };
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
  // Invert applies to colour textures too (tile mode's Invert; a slide always draws with invert false).
  expect(near(out.inverted.colour, [55, 215, 245]), `colour inverted ${out.inverted.colour}`).toBe(true);
  expect(out.again).toEqual(out.first);
});

// Shared by the cases below: a pane's tile canvas of `width` x `height` and a layer on it, in the page.
async function setUpLayer(page, width, height) {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await page.evaluate(([w, h]) => {
    const holder = document.createElement("div");
    holder.appendChild(document.getElementById("viewport-pane-template").content.cloneNode(true));
    document.body.appendChild(holder);
    const canvas = holder.querySelector(".viewer-tile-canvas");
    canvas.classList.remove("hidden");
    canvas.width = w;
    canvas.height = h;
    window.__tileTest = { canvas, layer: new DVTileLayer.GpuTileLayer(canvas) };
  }, [width, height]);
}

// Orientation pinned: texel (0,0) is top-left, x runs right and y down; uv [0.5, 1] shows only the left column, and the
// sampling never blends in the texture beyond that valid extent (gray and colour).
test("a 2x2 texture is drawn the right way up, and uv [0.5, 1] shows only its left column", async ({ page }) => {
  await setUpLayer(page, 32, 16);
  const out = await page.evaluate(() => {
    const { canvas, layer } = window.__tileTest;
    const { quadMatrix } = DVTileLayer;
    layer.upload("gray", { texture: { width: 2, height: 2, sampleFormat: "uint16", compression: "none", rescaleSlope: 1, rescaleIntercept: 0 }, dataBytes: new Uint8Array(new Uint16Array([0, 100, 200, 300]).buffer) });
    const rgb = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]); // red green / blue yellow
    layer.upload("rgb", { texture: { width: 2, height: 2, sampleFormat: "rgb8", compression: "none" }, dataBytes: rgb });
    const view = { centerX: 2, centerY: 1, scale: 8, rotation: 0, flipH: false, flipV: false, canvasWidth: 32, canvasHeight: 16 };
    const ctx = canvas.getContext("2d");
    const at = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3));
    const corners = (x0) => [at(x0 + 2, 2), at(x0 + 13, 2), at(x0 + 2, 13), at(x0 + 13, 13)];
    const draw = (key) => layer.draw({ quads: [
      { key, matrix: quadMatrix({ x: 0, y: 0, w: 2, h: 2 }, view), uv: [1, 1] },
      { key, matrix: quadMatrix({ x: 2, y: 0, w: 2, h: 2 }, view), uv: [0.5, 1] },
    ], windowCenter: 150, windowWidth: 301 });
    draw("gray");
    const gray = { whole: corners(0), half: corners(16) };
    draw("rgb");
    const colour = { whole: corners(0), half: corners(16) };
    return { gray, colour };
  });
  const g = (v) => [v, v, v];
  // 0, 100, 200, 300 under window 150/301: (v - 149.5) / 300 + 0.5 -> 0, 85, 170, 255.
  expect(out.gray.whole).toEqual([g(0), g(85), g(170), g(255)]);
  expect(out.gray.half).toEqual([g(0), g(0), g(170), g(170)]);
  expect(out.colour.whole).toEqual([[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]]);
  expect(out.colour.half).toEqual([[255, 0, 0], [255, 0, 0], [0, 0, 255], [0, 0, 255]]);
});

// A gzip payload (a remote source's studies.imageTexture may answer one): upload refuses it with TILE_UPLOAD_COMPRESSED,
// uploadAsync gunzips it and draws the same pixels as the uncompressed payload.
test("a gzip texture through uploadAsync draws the same pixels as the uncompressed one", async ({ page }) => {
  await setUpLayer(page, 32, 16);
  const out = await page.evaluate(async () => {
    const { canvas, layer } = window.__tileTest;
    const { quadMatrix } = DVTileLayer;
    const raw = new Uint8Array(new Int16Array([-50, 20, 70, -120]).buffer);
    const gzip = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
    const meta = { width: 2, height: 2, sampleFormat: "int16", rescaleSlope: 1, rescaleIntercept: 0 };
    let syncCode = null;
    try {
      layer.upload("z", { texture: { ...meta, compression: "gzip" }, dataBytes: gzip });
    } catch (error) {
      syncCode = error.code;
    }
    const plainBytes = await layer.uploadAsync("plain", { texture: { ...meta, compression: "none" }, dataBytes: raw });
    const gzipBytes = await layer.uploadAsync("z", { texture: { ...meta, compression: "gzip" }, dataBytes: gzip });
    const view = { centerX: 2, centerY: 1, scale: 8, rotation: 0, flipH: false, flipV: false, canvasWidth: 32, canvasHeight: 16 };
    layer.draw({ quads: [
      { key: "plain", matrix: quadMatrix({ x: 0, y: 0, w: 2, h: 2 }, view), uv: [1, 1] },
      { key: "z", matrix: quadMatrix({ x: 2, y: 0, w: 2, h: 2 }, view), uv: [1, 1] },
    ], windowCenter: 0, windowWidth: 256 });
    const data = canvas.getContext("2d").getImageData(0, 0, 32, 16).data;
    const left = [];
    const right = [];
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      left.push(data[(y * 32 + x) * 4]);
      right.push(data[(y * 32 + x + 16) * 4]);
    }
    return { syncCode, plainBytes, gzipBytes, left, right, distinct: new Set(left).size };
  });
  expect(out.syncCode).toBe("TILE_UPLOAD_COMPRESSED");
  expect(out.plainBytes).toBe(8);
  expect(out.gzipBytes).toBe(8);
  expect(out.distinct).toBeGreaterThan(3);
  expect(out.right).toEqual(out.left);
});

// A gray texture without rescale values reads as slope 1, intercept 0: an int16 one keeps its rebias.
test("an int16 texture without rescale values draws like one with slope 1 and intercept 0", async ({ page }) => {
  await setUpLayer(page, 32, 16);
  const out = await page.evaluate(() => {
    const { canvas, layer } = window.__tileTest;
    const { quadMatrix } = DVTileLayer;
    const raw = new Uint8Array(new Int16Array([-50, -50, -50, -50]).buffer);
    layer.upload("with", { texture: { width: 2, height: 2, sampleFormat: "int16", compression: "none", rescaleSlope: 1, rescaleIntercept: 0 }, dataBytes: raw });
    layer.upload("without", { texture: { width: 2, height: 2, sampleFormat: "int16", compression: "none" }, dataBytes: raw });
    const view = { centerX: 2, centerY: 1, scale: 8, rotation: 0, flipH: false, flipV: false, canvasWidth: 32, canvasHeight: 16 };
    layer.draw({ quads: [
      { key: "with", matrix: quadMatrix({ x: 0, y: 0, w: 2, h: 2 }, view), uv: [1, 1] },
      { key: "without", matrix: quadMatrix({ x: 2, y: 0, w: 2, h: 2 }, view), uv: [1, 1] },
    ], windowCenter: 0, windowWidth: 201 });
    const ctx = canvas.getContext("2d");
    return [ctx.getImageData(8, 8, 1, 1).data[0], ctx.getImageData(24, 8, 1, 1).data[0]];
  });
  expect(Math.abs(out[0] - 64)).toBeLessThanOrEqual(2);
  expect(out[1]).toBe(out[0]);
});

test("a texture upload WebGL refuses throws, holds no texture, and an earlier unrelated error does not fail the next upload", async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  const out = await page.evaluate(() => {
    const pane = document.getElementById("viewport-pane-template").content.cloneNode(true);
    const holder = document.createElement("div");
    holder.appendChild(pane);
    document.body.appendChild(holder);
    const canvas = holder.querySelector(".viewer-tile-canvas");
    const layer = new DVTileLayer.GpuTileLayer(canvas);
    const gl = layer.gl;
    const colour = (w, h) => ({ texture: { width: w, height: h, sampleFormat: "rgb8", compression: "none" }, dataBytes: new Uint8Array(w * h * 3) });
    // A texture bigger than the device allows: texImage2D sets INVALID_VALUE and returns normally.
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const realTexImage2D = gl.texImage2D.bind(gl);
    gl.texImage2D = (target, level, internal, w, h, ...rest) => realTexImage2D(target, level, internal, w === 2 ? max + 1 : w, h, ...rest);
    let refused = null;
    try { layer.upload("big", colour(2, 2)); } catch (error) { refused = error.message; }
    gl.texImage2D = realTexImage2D;
    const heldAfterRefusal = layer._textures.has("big");
    // A stale error left by someone else's call: the next upload is still good.
    gl.bindTexture(0x1234, null);
    let ok = true;
    try { layer.upload("good", colour(4, 4)); } catch { ok = false; }
    const held = layer._textures.has("good");
    layer.dispose();
    holder.remove();
    return { refused, heldAfterRefusal, ok, held };
  });
  expect(out.refused).toMatch(/GL error/);
  expect(out.heldAfterRefusal).toBe(false);
  expect(out).toMatchObject({ ok: true, held: true });
});
