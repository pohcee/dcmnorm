// The drawing tools beyond the brush on an image (src/viewer/segmentation-tools.js, segmentation-edit.js, segmentation-values.js): drawing on MPR planes, by the
// images' values, growing a region, work on a whole segment, and what a segmentation is saved as. What has to be in a mask is worked out
// from the images' places and values, pixel by pixel.
const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { addBall, c, open, openBall, pane, read, settle, view } = require("./segment-helpers");
const { openFiles } = require("./write-helpers");

test.beforeEach(() => test.slow());

// Every pixel that a segment has: "<slice>/<x>/<y>", by its name.
const masks = (page) => page.evaluate(async () => {
  const api = DV.viewerExtensions.segmentations;
  const out = {};
  for (const one of api.list()) {
    for (const s of one.segments) {
      const { size: [, columns], planes } = await api.mask({ segmentation: one.id, segment: s.uid });
      out[s.name] = planes.flatMap((p) => [...p.data].flatMap((v, i) => (v ? [`${Number(p.on.sop.split(".").pop()) - 1 + p.on.frame}/${i % columns}/${Math.floor(i / columns)}`] : []))).sort();
    }
  }
  return out;
});
const every = (S, isIn, isEven = false) => {
  const out = [];
  for (let k = 0; k < S.BALL.z.length; k++) for (let y = 0; y < S.BALL.rows; y++) for (let x = 0; x < S.BALL.columns; x++) if (isIn(S.ballPoint(k, x, y, isEven), k, x, y)) out.push(`${k}/${x}/${y}`);
  return out.sort();
};
const choose = (page, name) => c(page, (c, n) => DV.segmentTools.choose(c, n, { keep: true }), name);
const setTool = (page, change) => page.evaluate((t) => DV.segmentationEditor.setTool(t), change);
const say = (page) => page.locator("#status-text").textContent();

// Where a patient position is in the window, on the plane that the pane shows: {px: whole pixels, as a mouse has them, p: the position there}.
const at = (page, p) => page.evaluate((p) => {
  const c = DV.viewportGrid.activeController;
  const ctx = c.measureOverlay.context();
  const [sx, sy] = ctx.projection.toScreen(ctx.toImage(p));
  const box = c.measureOverlay._local({ clientX: 0, clientY: 0 });
  const px = [Math.round(sx - box[0]), Math.round(sy - box[1])];
  return { px, p: ctx.fromImage(ctx.projection.toImage([px[0] + box[0], px[1] + box[1]])) };
}, p);
// -> the positions that the mouse was at
async function drag(page, points, { key = null } = {}) {
  const were = [];
  if (key) await page.keyboard.down(key);
  for (const [i, wanted] of points.entries()) {
    const { px, p } = await at(page, wanted);
    were.push(p);
    await page.mouse.move(...px);
    if (!i) await page.mouse.down();
  }
  await page.mouse.up();
  if (key) await page.keyboard.up(key);
  await settle(page);
  return were;
}
const planeAt = async (page, name, point) => {
  await view(page, name);
  await c(page, (c, p) => c.mprController.setDepthFromPatientPoint(p), point);
  await settle(page);
};
const plane = (page) => c(page, (c) => { const { origin, rowDir, colDir } = c.mprController; return { origin, rowDir, colDir }; });
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const minus = (a, b) => a.map((v, i) => v - b[i]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const near = (p, a, b) => {
  const d = minus(b, a);
  const l = dot(d, d);
  const t = l ? Math.max(0, Math.min(1, dot(minus(p, a), d) / l)) : 0;
  return Math.hypot(...minus(p, a).map((v, i) => v - t * d[i]));
};
const count = (page, test) => page.evaluate((source) => {
  const from = DV.viewportGrid.activeController.mprController.gpuRenderer.canvas;
  const canvas = Object.assign(document.createElement("canvas"), { width: from.width, height: from.height });
  const ctx = canvas.getContext("2d");
  ctx.drawImage(from, 0, 0);
  const { data } = ctx.getImageData(0, 0, from.width, from.height);
  const is = new Function("r", "g", "b", `return ${source}`);
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (is(data[i], data[i + 1], data[i + 2])) n += 1;
  return n / (from.width / DV.viewportGrid.activeController.getViewportSize().width) ** 2;
}, test);

test("a brush on MPR planes: one voxel thick, as wide as its ring, and drawn there at once", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  await setTool(page, { size: 0.25 });
  const [mmRow, mmColumn] = S.BALL.spacing;
  const radius = (0.25 * 72 * mmColumn) / 2;
  for (const [name, middle] of [["coronal", [2, -5.7, 30]], ["sagittal", [6.1, -4, 28]], ["axial", [2, -4, 30.3]], ["oblique", [3, -5, 31]]]) {
    await planeAt(page, name === "oblique" ? "coronal" : name, middle);
    if (name === "oblique") await c(page, (c) => c.mprController.rotate(33, 21));
    await choose(page, "brush");
    const { origin, rowDir, colDir } = await plane(page);
    const normal = cross(rowDir, colDir);
    const on = (u, v) => origin.map((o, i) => o + u * rowDir[i] + v * colDir[i]);
    const [a, b] = await drag(page, [on(-6, 3), on(7, -4)]);
    const { "Segment 1": drawn } = await masks(page);
    expect(drawn.length, name).toBeGreaterThan(60);
    // Seen from the plane, every pixel is within the brush; and its voxel (half a step to each side) touches the plane.
    const thick = (Math.abs(dot(S.BALL.row, normal)) * mmColumn + Math.abs(dot(S.BALL.column, normal)) * mmRow) / 2 + 1.5 * Math.abs(dot(cross(S.BALL.row, S.BALL.column), normal));
    const placed = drawn.map((key) => key.split("/").map(Number)).map(([k, x, y]) => S.ballPoint(k, x, y));
    for (const p of placed) {
      const away = dot(minus(p, origin), normal);
      expect(Math.abs(away), name).toBeLessThanOrEqual(thick + 1e-3);
      expect(near(minus(p, normal.map((v) => v * away)), a, b), name).toBeLessThanOrEqual(radius + 0.02);
    }
    // And on the screen it covers what the ring went over.
    await page.evaluate(() => {
      DV.segmentations.setStyle({ mode: "fill", opacity: 1 });
      const [record] = DV.segmentations.all();
      DV.segmentationEditor.setProperties({ segmentation: record.id, segment: record.model.segments[0].uid }, { color: [255, 0, 0] });
    });
    await page.mouse.move(2, 2);
    await settle(page);
    const mm = await c(page, (c) => c.mprController.spacingMm);
    const shown = (await count(page, "r > 250 && g < 5 && b < 5")) * mm * mm;
    const wanted = Math.PI * radius ** 2 + 2 * radius * Math.hypot(...minus(b, a));
    expect(Math.abs(shown / wanted - 1), `${name}: ${shown} of ${wanted} mm²`).toBeLessThan(0.12);
    for (let i = 0; i < 2; i++) await page.keyboard.press("Control+z");
    expect(await masks(page)).toEqual({});
  }
});

test("a ball, outlines and the eraser on an MPR plane; the wheel still goes through the planes", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  await planeAt(page, "sagittal", S.BALL.centre);
  await setTool(page, { size: 0.3, ball: true });
  await choose(page, "brush");
  const x = (await plane(page)).origin[0];
  const radius = (0.3 * 72 * S.BALL.spacing[1]) / 2;
  const [middle] = await drag(page, [[x, -5.2, 30.4]]);
  expect((await masks(page))["Segment 1"]).toEqual(every(S, (p) => near(p, middle, middle) <= radius));
  await page.keyboard.press("Control+z");
  // A square, then a piece of it cut out with Shift.
  await choose(page, "freehand");
  const square = (y0, z0, y1, z1) => [[x, y0, z0], [x, y1, z0], [x, y1, z1], [x, y0, z1]];
  const row = every(S, () => true).filter((k) => k.startsWith("0/")).map((k) => k.split("/").map(Number)).map(([, px]) => px).find((px) => Math.abs(S.ballPoint(0, px, 0)[0] - x) <= S.BALL.spacing[1] / 2 + 1e-6);
  const inside = ([, y0, z0], [, y1, z1]) => every(S, (p, k, px) => px === row && p[1] > y0 && p[1] < y1 && p[2] > z0 && p[2] < z1);
  const [from, , to] = await drag(page, square(-15.13, 20.11, 9.13, 42.17));
  const big = inside(from, to);
  expect(big.length).toBeGreaterThan(100);
  expect((await masks(page))["Segment 1"]).toEqual(big);
  const [low, , high] = await drag(page, square(-6.13, 25.11, 3.13, 33.17), { key: "Shift" });
  const hole = new Set(inside(low, high));
  expect((await masks(page))["Segment 1"]).toEqual(big.filter((k) => !hole.has(k)));
  // The brush is still in the hand after the wheel.
  await page.mouse.wheel(0, 100);
  await settle(page);
  expect((await plane(page)).origin[0]).not.toBe(x);
  expect(await c(page, (c) => c.viewerToolMode)).toBe("segment-freehand");
  await c(page, (c) => c.setMprView("3d"));
  await expect(page.locator("#btn-tool-segment-group")).toBeHidden();
});

test("growing a region: the ball from its middle, through the slices or on the plane that is shown", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  const ball = every(S, (p) => S.inBall(p));
  await choose(page, "grow");
  await setTool(page, { through: true });
  await c(page, (c) => { while (!c.getSelectedImageInstance().sopInstanceUID.endsWith(".18") && c.stepImageSelection(1)); });
  await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid.activeController; return c._drawnKey === c._frameKey(c.getSelectedImageInstance(), 0); })).toBe(true);
  const click = async (point) => {
    const [px, py] = await page.evaluate((p) => {
      const c = DV.viewportGrid.activeController;
      const ctx = c.measureOverlay.context();
      const [sx, sy] = ctx.projection.toScreen(p);
      const box = c.measureOverlay._local({ clientX: 0, clientY: 0 });
      return [sx - box[0], sy - box[1]];
    }, point);
    await page.mouse.click(px, py);
  };
  await click([41.3, 36.2]);
  await expect.poll(async () => (await masks(page))["Segment 1"]).toEqual(ball);
  expect(await say(page)).toBe("Grown by values from 880 to 1120 HU");
  expect(await page.evaluate(() => DV.segmentations.all()[0].model.segments[0].source)).toEqual({ kind: "semiautomatic", name: "Region growing" });
  // Taken away again with Shift, only on this image.
  await setTool(page, { through: false });
  await page.keyboard.down("Shift");
  await click([41.3, 36.2]);
  await page.keyboard.up("Shift");
  await expect.poll(async () => (await masks(page))["Segment 1"]).toEqual(ball.filter((k) => !k.startsWith("17/")));
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await planeAt(page, "coronal", S.BALL.centre);
  await choose(page, "grow");
  await drag(page, [S.BALL.centre]);
  await expect.poll(async () => ((await masks(page))["Segment 1"] || []).length).toBeGreaterThan(300);
  const flat = (await masks(page))["Segment 1"];
  const { origin } = await plane(page);
  const inBall = new Set(ball);
  for (const key of flat) {
    const [k, x, y] = key.split("/").map(Number);
    expect(inBall.has(key)).toBe(true);
    expect(Math.abs(S.ballPoint(k, x, y)[1] - origin[1])).toBeLessThan((Math.cos(Math.PI / 12) * 1.5 + 3 * Math.sin(Math.PI / 12)) / 2 + 0.01);
  }
  await setTool(page, { through: true });
  await drag(page, [S.BALL.centre]);
  await expect.poll(async () => (await masks(page))["Segment 1"]).toEqual(ball);
});

test("the brush within a range of values: on an image, as a ball, and on an MPR plane", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  await c(page, (c) => c.openToolPanel && c.openToolPanel());
  await choose(page, "brush");
  await page.locator("#btn-tool-segment-toggle").click();
  const panel = page.locator("#segment-tool-panel");
  await panel.getByLabel("Only values in a range").check();
  // As the window (400, 1200 wide) until others are typed in.
  await expect(panel.getByLabel("Lowest value")).toHaveValue("-200");
  await panel.getByLabel("Lowest value").fill("1500");
  await panel.getByLabel("Lowest value").press("Tab");
  await panel.getByLabel("Highest value").fill("900");
  await panel.getByLabel("Highest value").press("Tab");
  await expect(panel.getByLabel("Lowest value")).toHaveValue("900");
  await expect(panel.getByLabel("Highest value")).toHaveValue("1500");
  await expect(panel).toContainText("HU");
  await page.locator("#btn-tool-segment-toggle").click();
  await setTool(page, { size: 0.9 });
  await c(page, (c) => { while (!c.getSelectedImageInstance().sopInstanceUID.endsWith(".10") && c.stepImageSelection(1)); });
  await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid.activeController; return c._drawnKey === c._frameKey(c.getSelectedImageInstance(), 0); })).toBe(true);
  const box = await pane(page).locator(".viewport-area").boundingBox();
  const middle = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(...middle);
  await expect.poll(() => page.evaluate(() => [...DV.segmentationEditor.values.held.keys()].some((k) => k.endsWith(".10/0")))).toBe(true);
  await page.mouse.click(...middle);
  await settle(page);
  const onSlice = every(S, (p, k, x, y) => k === 9 && S.inBall(p) && Math.hypot((x + 0.5 - 40) * 1.25, (y + 0.5 - 36) * 1.5) <= (0.9 * 72 * 1.25) / 2);
  expect(onSlice.length).toBeGreaterThan(100);
  expect((await masks(page))["Segment 1"]).toEqual(onSlice);
  expect(await page.evaluate(() => DV.segmentations.all()[0].model.segments[0].source.name)).toBe("Value range");
  await page.keyboard.press("Control+z");
  await planeAt(page, "coronal", S.BALL.centre);
  await setTool(page, { ball: true });
  await choose(page, "brush");
  // This volume is made of tilted slices, so the images' own values are read; they are asked for as soon as the pointer is there.
  await page.mouse.move(...(await at(page, S.BALL.centre)).px);
  await expect.poll(() => page.evaluate(() => [...DV.segmentationEditor.values.held.keys()].length)).toBe(30);
  await drag(page, [S.BALL.centre]);
  await expect.poll(async () => (await masks(page))["Segment 1"]).toEqual(every(S, (p) => S.inBall(p)));
});

test("a color image has no values: growing is off and says why", async ({ page }, testInfo) => {
  await open(page, testInfo, "color", []);
  await page.keyboard.press("b");
  await page.locator("#btn-tool-segment-toggle").click();
  const grow = page.locator("#segment-tool-panel").getByRole("button", { name: "Grow region" });
  await expect(grow).toBeDisabled();
  await expect(grow).toHaveAttribute("title", "A color image has no values to go by");
  await expect(page.locator("#segment-tool-panel").getByLabel("Only values in a range")).toHaveCount(0);
});

for (const kind of ["dx", "us"]) {
  test(`growing on ${kind}: the shape that was clicked`, async ({ page }, testInfo) => {
    const S = await open(page, testInfo, kind, []);
    await choose(page, "grow");
    await setTool(page, { through: true });
    const [slice, frame] = await page.evaluate(() => [0, DV.viewportGrid.activeController.selectedFrameIndex || 0]);
    const k = kind === "dx" ? 1 : frame;
    const wanted = [];
    for (let y = 0; y < 33; y++) for (let x = 0; x < 35; x++) if (S.labelAt(k, x, y) === 1) wanted.push([x, y]);
    const [px, py] = await page.evaluate((p) => {
      const c = DV.viewportGrid.activeController;
      const [sx, sy] = c.measureOverlay.context().projection.toScreen(p);
      const box = c.measureOverlay._local({ clientX: 0, clientY: 0 });
      return [sx - box[0], sy - box[1]];
    }, [wanted[0][0] + 3.5, wanted[0][1] + 3.5]);
    await page.mouse.click(px, py);
    await expect.poll(async () => ((await masks(page))["Segment 1"] || []).map((s) => s.split("/").slice(1).join()).sort()).toEqual(wanted.map((p) => p.join()).sort());
    expect(slice).toBe(0);
  });
}

test("work on a whole segment: between slices, the largest piece, holes, smooth, each undone by itself", async ({ page }, testInfo) => {
  const S = await openBall(page, testInfo);
  // Every sixth slice of the ball, with a hole in one and a speck beside it.
  await addBall(page, S, { every: 6 });
  await page.evaluate(() => {
    const [record] = DV.segmentations.all();
    record.model.extension = null;
    DV.segmentationEditor.setActive({ segmentation: record.id, segment: record.model.segments[0].uid });
  });
  await choose(page, "brush");
  await page.locator("#btn-tool-segment-toggle").click();
  const panel = page.locator("#segment-tool-panel");
  const start = (await masks(page)).Ball;
  await panel.getByRole("button", { name: "Fill between slices" }).click();
  await expect.poll(async () => (await masks(page)).Ball.length).toBeGreaterThan(start.length * 3);
  const filled = (await masks(page)).Ball;
  const on = start.map((s) => Number(s.split("/")[0]));
  const wanted = new Set(every(S, (p, k) => S.inBall(p) && k >= Math.min(...on) && k <= Math.max(...on)));
  const wrong = filled.filter((k) => !wanted.has(k)).length + [...wanted].filter((k) => !filled.includes(k)).length;
  expect(wrong / wanted.size, `${wrong} of ${wanted.size}`).toBeLessThan(0.15);
  const paint = (k, x, y, w, h, erase) => page.evaluate(([k, x, y, w, h, erase]) => {
    const [record] = DV.segmentations.all();
    DV.segmentationEditor.change("reader", (step) => step.draw(record).paint(record.model.segments[0].slot, k, { x, y, w, h, data: new Uint8Array(w * h).fill(1) }, { erase }));
  }, [k, x, y, w, h, erase]);
  await paint(17, 40, 35, 3, 3, true); // closed on all sides, also by the slices next to it
  await paint(17, 2, 2, 2, 2, false);
  const spoiled = (await masks(page)).Ball;
  expect(spoiled.length).toBe(filled.length - 9 + 4);
  await panel.getByRole("button", { name: "Keep the largest piece" }).click();
  await expect.poll(async () => (await masks(page)).Ball.length).toBe(filled.length - 9);
  await panel.getByRole("button", { name: "Fill holes" }).click();
  await expect.poll(async () => (await masks(page)).Ball).toEqual(filled);
  await panel.getByRole("button", { name: "Smooth" }).click();
  await expect.poll(async () => JSON.stringify((await masks(page)).Ball) !== JSON.stringify(filled)).toBe(true);
  const smooth = (await masks(page)).Ball;
  expect(Math.abs(smooth.length / filled.length - 1)).toBeLessThan(0.05);
  for (const before of [filled, spoiled.filter((k) => !/^17\/[23]\/[23]$/.test(k)), spoiled]) {
    await panel.getByRole("button", { name: "Undo" }).click();
    expect((await masks(page)).Ball).toEqual(before);
  }
  // Nothing between slices that follow one another.
  await panel.getByRole("button", { name: "Fill between slices" }).click();
  await expect(page.locator("#status-text")).toHaveText("Ball has no empty slices between drawn ones");
  await panel.getByRole("button", { name: "Redo" }).click();
  await expect.poll(async () => (await masks(page)).Ball.length).toBe(filled.length - 9);
});

test("saved as a label map and as probabilities, and read back; overlapping segments can't be a label map", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("dv-identity-name", "Ana"));
  await open(page, testInfo, "ct", []);
  const box = await pane(page).locator(".viewport-area").boundingBox();
  const side = Math.min(box.width, box.height);
  const stroke = async (points) => {
    for (const [i, [x, y]] of points.entries()) {
      await page.mouse.move(box.x + box.width / 2 + x * side, box.y + box.height / 2 + y * side);
      if (!i) await page.mouse.down();
    }
    await page.mouse.up();
    await settle(page);
  };
  await page.evaluate(() => DV.segmentationEditor.setTool({ size: 0.2 }));
  await page.keyboard.press("b");
  await stroke([[-0.1, 0], [0.1, 0]]);
  await page.locator("#btn-tool-segment-toggle").click();
  const panel = page.locator("#segment-tool-panel");
  await panel.getByRole("button", { name: "New segment" }).click();
  await panel.getByLabel("Segments may overlap").check();
  await stroke([[0, -0.1], [0, 0.1]]);
  await page.getByRole("tab", { name: "Segments" }).click();
  const format = page.getByLabel("Saved as");
  await expect(format.locator('option[value="labelmap"]')).toHaveAttribute("disabled", "");
  await expect(format).toHaveAttribute("title", /only, and here some are of two/);
  const both = await masks(page);
  await format.selectOption("fractional");
  expect(await masks(page)).toEqual(both);
  const files = [];
  const save = async () => {
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#dv-btn-save").click()]);
    const file = testInfo.outputPath(`saved${files.length}.dcm`);
    await download.saveAs(file);
    await expect.poll(() => page.evaluate(() => DVStudySave.state().dirty.segmentations)).toBe(0);
    files.push(file);
  };
  // A soft brush, and what is less than half isn't in the outline.
  await page.locator("#btn-tool-segment-toggle").click();
  await panel.getByLabel("Soft edge").check();
  await stroke([[0.2, 0.2]]);
  const parts = await page.evaluate(async () => {
    const api = DV.viewerExtensions.segmentations;
    const [one] = api.list();
    const { planes } = await api.mask({ segmentation: one.id, segment: one.segments[1].uid }, { encoding: "fraction" });
    return [...new Set(planes[0].data)].filter((v) => v > 0 && v < 255).length;
  });
  expect(parts).toBeGreaterThan(3);
  const soft = await masks(page);
  await save();
  await page.keyboard.press("Control+z"); // the soft stroke
  await page.keyboard.press("Control+z"); // the format
  await expect(format).toHaveValue("binary");
  expect(await masks(page)).toEqual(both);
  await page.keyboard.press("Control+z"); // what lay over the first
  await format.selectOption("labelmap");
  if (!(await panel.isVisible())) await page.locator("#btn-tool-segment-toggle").click();
  await panel.getByLabel("Segments may overlap").check();
  await stroke([[0, -0.1], [0, 0.1]]);
  const flat = await masks(page);
  expect(Object.values(flat).flat().length).toBe(new Set(Object.values(flat).flat()).size);
  await save();
  // In a browser that has no draft of it.
  const reopen = async (file) => {
    const context = await page.context().browser().newContext();
    const other = await context.newPage();
    const sources = fs.readdirSync(testInfo.outputDir).filter((f) => /^ct\d+\.dcm$/.test(f)).map((f) => testInfo.outputPath(f));
    await other.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await openFiles(other, [...sources, file]);
    await expect(pane(other)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    await read(other);
    const there = { kinds: await other.evaluate(() => DV.segmentations.all().map((r) => r.kind)), masks: await masks(other) };
    await context.close();
    return there;
  };
  expect(await reopen(files[0])).toEqual({ kinds: ["fractional"], masks: soft });
  expect(await reopen(files[1])).toEqual({ kinds: ["labelmap"], masks: flat });
});
