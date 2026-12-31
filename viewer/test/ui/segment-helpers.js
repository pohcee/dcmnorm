// What the specs of segmentations share: the synthetic images of test/segmentation-fixtures.mjs opened in the local viewer, with files of
// test/files/seg.
const fs = require("node:fs");
const path = require("node:path");
const { expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();
const load = () => import(path.join(__dirname, "../segmentation-fixtures.mjs"));

async function open(page, testInfo, kind, segs) {
  const S = await load();
  const wasm = await (await import(path.join(__dirname, "../fixtures.mjs"))).loadWasm();
  const files = [...S.sourceImages(wasm, kind), ...segs.map((name) => ({ name: `${name}.dcm`, bytes: S.segFile(name) }))].map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, files);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await showStored(page);
  await read(page);
  return S;
}
// Those of the study are off when it is opened, until the reader or the host turns them on.
const showStored = (page) => page.evaluate(() => { for (const { id } of DV.segmentations.records(DV.getStudyUid())) DV.segmentations.setVisible({ segmentation: id }, true); });
// Every segmentation of the open study is read whole.
const read = (page) => page.evaluate(async () => {
  const store = DV.segmentations;
  for (const record of store.records(DV.getStudyUid())) await store.whole(record);
});
const settle = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// ---- the ball of test/segmentation-fixtures.mjs, in a stack that can be an MPR ----

const PET = "1.2.826.0.1.3680043.10.1561.90.7";

// structures: true, or options of ballStructures: with the ball as an RT Structure Set. maps(S, wasm): parametric maps, as bytes. before(page): once the viewer is there, before the files are. -> the fixtures, with what ballStructures gives as `structures`
async function openBall(page, testInfo, { pet = null, structures = null, surfaces = false, part = null, moments = null, twice = !!moments, maps = null, before = null, across = undefined } = {}) {
  const S = await load();
  const wasm = await (await import(path.join(__dirname, "../fixtures.mjs"))).loadWasm();
  const given = [...S.ballImages(wasm, { isEven: !!pet, across }), ...(twice ? S.ballImages(wasm, { first: S.BALL.z.length + 1 }) : []), ...(pet ? S.ballImages(wasm, { series: PET, name: "pet", every: 2, modality: "PT", isEven: true, ...pet }) : [])];
  const made = structures ? S.ballStructures(wasm, structures === true ? {} : structures) : null;
  const files = [...given, ...(part ? [{ name: "part.dcm", bytes: S.ballPart(wasm, part) }] : []), ...(moments ? [{ name: "moments.dcm", bytes: S.ballMoments(wasm, moments) }] : []), ...(maps ? maps(S, wasm).map((bytes, i) => ({ name: `map${i}.dcm`, bytes })) : []), ...(surfaces ? [{ name: "surfaces.dcm", bytes: S.ballSurfaces(wasm) }] : []), ...(made ? [{ name: "structures.dcm", bytes: made.bytes }] : [])].map(({ name, bytes }) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  if (before) await before(page);
  await openFiles(page, files);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  // Half the window: without a graphics processor a volume takes as long as its pane has pixels.
  await page.evaluate(() => DV.viewportGrid.controllers.length === 1 && DV.viewportGrid.setLayout("1x2", { autoFill: false })); // eslint-disable-line no-undef
  await showStored(page);
  return made ? { ...S, structures: made } : S;
}

// The ball as a segment on the images of `series`, by code. `parts`: also the half of it with x < its middle, as another one.
async function addBall(page, S, { series = S.BALL.series, every = 1, parts = false, isEven = false } = {}) {
  const { rows, columns, z, centre } = S.BALL;
  const planes = z.map((_, k) => k).filter((k) => k % every === 0).map((k) => {
    const [all, half] = [[], []];
    for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
      const p = S.ballPoint(k, x, y, isEven);
      if (!S.inBall(p)) continue;
      (parts && p[0] < centre[0] ? half : all).push(y * columns + x);
    }
    return { sop: `${series}.${k + 1}`, all, half };
  }).filter((p) => p.all.length || p.half.length);
  return page.evaluate(async ({ planes, series, rows, columns, parts }) => {
    const api = DV.viewerExtensions.segmentations;
    const id = await api.create({ on: { series }, title: "Ball" });
    const add = (name, color, key) => api.add(id, { label: { id: name, name, color, category: { value: "49755003", scheme: "SCT", meaning: "Morphologically Abnormal Structure" }, type: { value: "4147007", scheme: "SCT", meaning: "Mass" } }, source: { kind: "manual" } }, {
      size: [rows, columns],
      planes: planes.filter((p) => p[key].length).map((p) => {
        const data = new Uint8Array(rows * columns);
        for (const i of p[key]) data[i] = 1;
        return { on: { sop: p.sop, frame: 0 }, encoding: "bytes", data };
      }),
    });
    const a = await add("Ball", "#ff0000", "all");
    if (parts) await add("Half", "#0000ff", "half");
    return { id, segment: a.segment || a };
  }, { planes, series, rows, columns, parts });
}

const c = (page, fn, arg) => page.evaluate(([source, a]) => new Function("c", "a", `return (${source})(c, a)`)(DV.viewportGrid.activeController, a), [String(fn), arg]);
const drawn = (page) => page.waitForFunction(() => {
  const m = DV.viewportGrid.activeController.mprController;
  return m.active && m.gpuMode && !m.buildingVolume && !m._fillsSelectedVolume();
}, null, { timeout: 60000 });

async function view(page, name) {
  await c(page, (c, v) => c.setMprView(v), name);
  await drawn(page);
  await settle(page);
}

// The pane's canvas: its pixels as the page sees them.
async function pixels(page, name) {
  await settle(page);
  await page.evaluate((key) => {
    const from = DV.viewportGrid.activeController.mprController.gpuRenderer.canvas;
    const canvas = Object.assign(document.createElement("canvas"), { width: from.width, height: from.height });
    const ctx = canvas.getContext("2d");
    ctx.drawImage(from, 0, 0);
    (window.__p ||= {})[key] = ctx.getImageData(0, 0, from.width, from.height);
  }, name);
}

// Of the pixels that are the ball's in the bare picture, how many have the colour of what `show(true)` puts over it, and how many of the others.
async function coverage(page, color, show) {
  await show(false);
  await pixels(page, "bare");
  await show(true);
  await pixels(page, "over");
  return page.evaluate(([r, g, b]) => {
    const { bare, over } = window.__p;
    const out = { ball: 0, covered: 0, missing: 0, extra: 0 };
    for (let i = 0; i < bare.data.length; i += 4) {
      const isBall = bare.data[i] >= 128;
      const isOver = Math.abs(over.data[i] - r) < 4 && Math.abs(over.data[i + 1] - g) < 4 && Math.abs(over.data[i + 2] - b) < 4;
      if (isBall) out.ball += 1;
      if (isOver) out.covered += 1;
      if (isBall && !isOver) out.missing += 1;
      if (!isBall && isOver) out.extra += 1;
    }
    return out;
  }, color);
}

const agrees = ({ ball, missing, extra }, share = 0.02) => {
  expect(ball).toBeGreaterThan(3000);
  expect((missing + extra) / ball, JSON.stringify({ ball, missing, extra })).toBeLessThan(share);
};

// A region of the reader's on what the active pane shows, in the pixels of its image (of an MPR those of the pane). -> the lines of its label
async function region(page, type, points) {
  await page.evaluate(([type, points]) => {
    const c = DV.viewportGrid.activeController;
    const { measureOverlay } = c;
    const store = DV.studyStore.getMeasurementStore();
    for (const { id } of store.list()) store.remove(id);
    store.add(measureOverlay._newRecord(measureOverlay.context(), type, points));
    c._renderMeasurements();
  }, [type, points]);
  return regionLines(page);
}
async function regionLines(page) {
  const read = () => page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.groups.flatMap((g) => (g.label ? g.label.lines : [])));
  await expect.poll(async () => (await read()).join()).not.toContain("…");
  return read();
}

// Every pixel that a segment has: {name: ["<slice>/<x>/<y>"]}.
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

// The unsaved segmentations as files of the test's folder.
async function saveAs(page, testInfo, name) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#dv-btn-save").click()]);
  const file = testInfo.outputPath(name);
  await download.saveAs(file);
  await expect.poll(() => page.evaluate(() => DVStudySave.state().dirty.segmentations)).toBe(0);
  return file;
}

// Files in a browser that has no draft of them -> what there is of segmentations.
async function openFresh(page, files) {
  const context = await page.context().browser().newContext();
  const other = await context.newPage();
  await other.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(other, files);
  await expect(pane(other)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await read(other);
  const there = { kinds: await other.evaluate(() => DV.segmentations.all().map((r) => r.kind)), masks: await masks(other) };
  await context.close();
  return there;
}

module.exports = { showStored, masks, openFresh, saveAs, PET, addBall, agrees, c, coverage, pixels, region, regionLines, open, openBall, pane, load, read, settle, view };
