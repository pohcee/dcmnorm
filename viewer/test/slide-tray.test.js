// The slide tray (src/viewer/slide-tray-model.js): which series are slides, what each is called, which comes next; and
// the slide viewport's load ahead (src/viewer/slide-viewport.js setAhead / initialTiles) without a page.
const test = require("node:test");
const assert = require("node:assert/strict");
const T = require("../src/viewer/slide-tray-model.js");
const M = require("../src/viewer/slide-model.js");
const L = require("../src/viewer/tile-layer.js");
const V = require("../src/viewer/slide-viewport.js");

globalThis.DVSlideModel = M;
globalThis.DVTileLayer = L;

// ---- labels ----

const code = (value, scheme, meaning) => ({ CodeValue: value, CodingSchemeDesignator: scheme, CodeMeaning: meaning });
const USING = code("424361007", "SCT", "Using substance");
const substance = (meaning) => ({ ValueType: "CODE", ConceptNameCodeSequence: [USING], ConceptCodeSequence: [code("x", "SCT", meaning)] });
const specimen = ({ id, short, steps = [] }) => ({
  SpecimenIdentifier: id,
  ...(short ? { SpecimenShortDescription: short } : {}),
  SpecimenPreparationSequence: steps.map((items) => ({ SpecimenPreparationStepContentItemSequence: items })),
});

test("a slide is called by its specimen and stain; hematoxylin with eosin is H&E", () => {
  const md = {
    ContainerIdentifier: "S-1",
    SpecimenDescriptionSequence: [specimen({ id: "A1", short: "Part A, block 1", steps: [
      [{ ValueType: "CODE", ConceptNameCodeSequence: [code("111701", "DCM", "Processing type")], ConceptCodeSequence: [code("127790008", "SCT", "Staining")] }],
      [substance("hematoxylin stain"), substance("water soluble eosin stain")],
    ] })],
  };
  const label = T.slideLabel(md, { seriesDescription: "Slide scan", number: 2 });
  assert.equal(label.text, "Part A, block 1 · H&E");
  assert.equal(label.specimen, "Part A, block 1");
  assert.equal(label.stain, "H&E");
  assert.equal(label.container, "S-1");
  assert.match(label.title, /Stain: H&E \(hematoxylin stain, water soluble eosin stain\)/);
  assert.match(label.title, /Slide ID: S-1/);
  assert.match(label.title, /Slide scan/);
});

test("the specimen identifier stands in for a short description; other stains are their names; a text value counts", () => {
  const md = { SpecimenDescriptionSequence: [specimen({ id: "B2", steps: [[substance("Ki-67 antibody"), { ConceptNameCodeSequence: [code("G-C350", "SRT", "Using substance")], TextValue: "DAB" }]] })] };
  assert.equal(T.slideLabel(md).text, "B2 · Ki-67 antibody + DAB");
  // Only the stain.
  const stainOnly = { SpecimenDescriptionSequence: [{ SpecimenPreparationSequence: [{ SpecimenPreparationStepContentItemSequence: [substance("periodic acid Schiff stain")] }] }] };
  assert.equal(T.slideLabel(stainOnly).text, "periodic acid Schiff stain");
  // Several specimens on one slide.
  assert.equal(T.slideLabel({ SpecimenDescriptionSequence: [specimen({ id: "1" }), specimen({ id: "2", short: "Margin" })] }).text, "1, Margin");
  // Values as arrays (multi-valued, as some metadata gives every value).
  assert.equal(T.slideLabel({ SpecimenDescriptionSequence: [{ SpecimenIdentifier: ["C3"] }] }).text, "C3");
});

test("without a specimen a slide is its container, else its series description, else Slide N", () => {
  assert.equal(T.slideLabel({ ContainerIdentifier: "GLASS-7" }, { seriesDescription: "x" }).text, "GLASS-7");
  assert.equal(T.slideLabel({}, { seriesDescription: "  Frozen section " }).text, "Frozen section");
  assert.equal(T.slideLabel(null, { number: 3 }).text, "Slide 3");
  assert.equal(T.slideLabel({}, { number: 3 }).title, "Slide 3");
  // Hematoxylin alone is not H&E.
  assert.equal(T.stainText(["hematoxylin stain"]), "hematoxylin stain");
  assert.equal(T.stainText(["Haematoxylin", "Eosin Y"]), "H&E");
  assert.equal(T.stainText(["hematoxylin stain", "eosin stain", "alcian blue stain"]), "hematoxylin stain + eosin stain + alcian blue stain");
});

// ---- tray order ----

const slideSeries = (uid, levels = 1) => ({ seriesInstanceUID: uid, slide: { levels: Array.from({ length: levels }, (_, i) => ({ sopInstanceUID: `${uid}.${i}` })) } });

test("the tray lists the series that open as a slide, in series order; next and previous skip the others and stop at the ends", () => {
  const list = [slideSeries("a"), { seriesInstanceUID: "ct" }, slideSeries("b"), { seriesInstanceUID: "label-only", slide: { levels: [] } }, slideSeries("c")];
  const slides = T.traySlides(list);
  assert.deepEqual(slides.map((s) => s.seriesIndex), [0, 2, 4]);
  assert.equal(T.positionOf(slides, 2), 1);
  assert.equal(T.positionOf(slides, 1), -1);
  assert.equal(T.stepSlide(slides, 0, 1), 2);
  assert.equal(T.stepSlide(slides, 2, 1), 4);
  assert.equal(T.stepSlide(slides, 4, 1), null);
  assert.equal(T.stepSlide(slides, 0, -1), null);
  assert.equal(T.stepSlide(slides, 4, -1), 2);
  assert.equal(T.stepSlide(slides, 1, 1), null); // not a slide of the tray
  assert.deepEqual(T.aheadOf(slides, 0).map((s) => s.seriesInstanceUID), ["b"]);
  assert.deepEqual(T.aheadOf(slides, 2, 2).map((s) => s.seriesInstanceUID), ["c"]);
  assert.deepEqual(T.aheadOf(slides, 4), []);
  assert.equal(T.AHEAD_SLIDES, 1);
});

// ---- the load-ahead plan ----

const level = (sop, columns, rows, tile) => ({ level: { sopInstanceUid: sop, totalColumns: columns, totalRows: rows, tileColumns: tile, tileRows: tile,
  focalPlanes: 1, opticalPaths: 1, samplesPerPixel: 3, imageType: ["ORIGINAL", "PRIMARY", "VOLUME"] },
  tiles: { kind: "full", tilesAcross: Math.ceil(columns / tile), tilesDown: Math.ceil(rows / tile) } });
const layoutOf = (prefix, columns = 4096, rows = 3072) => ({ levels: [level(`${prefix}0`, columns, rows, 256), level(`${prefix}1`, columns / 4, rows / 4, 256), level(`${prefix}2`, columns / 16, rows / 16, 256)], extras: [], opticalPaths: [] });

test("initialTiles is the fitted view's: every tile of a small coarsest level first, then the chosen level's in view, nearest the centre first", () => {
  const slide = M.buildSlide(layoutOf("s"));
  const plan = V.initialTiles(slide, { width: 800, height: 600, dpr: 1, maxTiles: 1000 });
  const fit = M.fitCamera(slide, 800, 600);
  const chosen = M.chooseLevel(slide, fit.scale, null);
  assert.equal(chosen, 1); // 4096 px fitted into 800: the 1/4 level (1024 px) is the coarsest no coarser than a screen pixel
  // The coarsest level (1 tile) first, then the 1/4 level's 4 x 3 tiles.
  assert.deepEqual(plan.map((t) => t.level), [2, ...Array(12).fill(1)]);
  assert.deepEqual(plan.map((t) => t.key).slice(0, 1), ["s2:0"]);
  for (let i = 2; i < plan.length; i++) assert.ok(plan[i].distance >= plan[i - 1].distance);
  // DPR 2: the base level's pixels are what the screen can show.
  const hidpi = V.initialTiles(slide, { width: 800, height: 600, dpr: 2, maxTiles: 1000 });
  assert.ok(hidpi.some((t) => t.level === 1) === false && hidpi.some((t) => t.level === 0));
  // The cap.
  assert.equal(V.initialTiles(slide, { width: 800, height: 600, dpr: 2, maxTiles: 5 }).length, 5);
  assert.equal(V.initialTiles(slide, { width: 800, height: 600, dpr: 2 }).length, Math.min(V.AHEAD_MAX_TILES, hidpi.length));
});

// A slide viewport over fakes: a source whose requests answer when flush() says, a layer that uploads at once.
function harness({ width = 800, height = 600 } = {}) {
  const layouts = { A: layoutOf("a"), B: layoutOf("b"), C: layoutOf("c", 2048, 1536) };
  const log = [];
  const cancelled = [];
  const pending = new Map();
  let seq = 0;
  const source = {
    wsRequest(action, params) {
      const requestId = `r${++seq}`;
      let settle;
      const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
      promise.requestId = requestId;
      log.push({ requestId, action, ...params });
      pending.set(requestId, { action, params, settle });
      return promise;
    },
    cancel(ids) {
      for (const id of ids) {
        cancelled.push(id);
        const p = pending.get(id);
        pending.delete(id);
        if (p) p.settle.reject(Object.assign(new Error("cancelled"), { code: "CANCELLED" }));
      }
    },
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  // Answers every pending request (and those they lead to) until none is left, or `max` rounds.
  const flush = async (max = 50) => {
    for (let round = 0; round < max && pending.size; round++) {
      for (const [id, p] of [...pending]) {
        pending.delete(id);
        if (p.action === "studies.wsiLayout") p.settle.resolve({ layout: layouts[p.params.seriesInstanceUID] });
        else p.settle.resolve({ texture: {}, dataBytes: new Uint8Array(4) });
      }
      await tick();
      await tick();
    }
  };
  const layer = { disposed: false, uploadAsync: async () => 1024, release() {}, draw() { return true; } };
  const win = { devicePixelRatio: 1, requestAnimationFrame: () => 1, cancelAnimationFrame() {} };
  const area = { clientWidth: width, clientHeight: height, addEventListener() {}, removeEventListener() {} };
  const canvas = { ownerDocument: { defaultView: win }, classList: { add() {}, remove() {} }, width: 0, height: 0 };
  const cache = new L.TileCache({ onEvict: (key, value) => { if (value && value.owner) { value.owner._ownKeys.delete(key); value.owner._aheadKeys.delete(key); } } });
  const controller = { studyEntry: { studyInstanceUID: "ST" } };
  const v = new V.SlideViewport({ controller, area, canvas, source, cache, layer });
  // No page: a draw only marks the slide drawn (what the load ahead waits for).
  v.render = () => { v._drawn = true; v._pumpAhead(); };
  const series = (uid) => ({ seriesInstanceUID: uid, instances: [{ studyInstanceUID: "ST", sopInstanceUID: `${uid}.x` }] });
  return { v, log, cancelled, pending, flush, tick, cache, series };
}

const count = (log, action, from = 0) => log.slice(from).filter((r) => r.action === action).length;

test("the next slide is loaded ahead once the slide on screen is drawn, and opens from it without asking again", async () => {
  const h = harness();
  const { v, log } = h;
  v.setAhead([h.series("B")]); // before the slide on screen opens: nothing is asked for yet
  const opening = v.open(h.series("A"));
  assert.equal(count(log, "studies.wsiLayout"), 1);
  await h.flush(1);
  await opening;
  // A's tiles are requested; nothing of B while they are.
  assert.ok(log.filter((r) => r.action === "studies.wsiTile").every((r) => r.sopInstanceUID.startsWith("a")));
  assert.ok(!log.some((r) => r.seriesInstanceUID === "B"));
  // At most AHEAD_IN_FLIGHT at a time: check while answering one round after another.
  let most = 0;
  for (let i = 0; i < 100 && h.pending.size; i++) {
    const aheadPending = [...h.pending.values()].filter((p) => p.params.seriesInstanceUID === "B" || String(p.params.sopInstanceUID || "").startsWith("b")).length;
    most = Math.max(most, aheadPending);
    await h.flush(1);
  }
  assert.ok(most >= 1 && most <= V.AHEAD_IN_FLIGHT, String(most));
  const slideB = M.buildSlide(layoutOf("b"));
  const plan = V.initialTiles(slideB, { width: 800, height: 600, dpr: 1 });
  assert.equal(count(log, "studies.wsiLayout"), 2);
  assert.deepEqual(log.filter((r) => String(r.sopInstanceUID || "").startsWith("b")).map((r) => `${r.sopInstanceUID}:${r.frameIndex}`), plan.map((t) => t.key));
  const ahead = v._aheadForTest;
  assert.deepEqual(ahead.slides.map((s) => [s.series, s.layout, s.tiles]), [["B", true, plan.length]]);
  // Unpinned: what is loaded ahead can be evicted like any tile not on screen.
  assert.ok([...v._aheadKeys].every((key) => !h.cache._pinned.has(key)));
  // "Next": B opens with no layout request and no tile request for its initial view.
  const before = log.length;
  v.close();
  const opened = await v.open(h.series("B"));
  assert.equal(opened, true);
  assert.equal(count(log, "studies.wsiLayout", before), 0);
  assert.equal(count(log, "studies.wsiTile", before), 0);
  assert.equal(v.slide.base.sop, "b0");
  assert.equal(v._aheadForTest.slides.length, 0);
  assert.ok(v._ownKeys.size >= plan.length);
});

test("load ahead waits while the view needs tiles, is cancelled on close and dropped when left out of the list", async () => {
  const h = harness();
  const { v, log, cancelled } = h;
  const opening = v.open(h.series("A"));
  await h.flush(1);
  await opening;
  await h.flush(); // A drawn and idle
  v.setAhead([h.series("B")]);
  assert.equal(count(log, "studies.wsiLayout"), 2); // B's layout asked for at once: A is idle
  await h.flush(1);
  await h.tick();
  const inflight = v._aheadForTest.inflight;
  assert.equal(inflight, V.AHEAD_IN_FLIGHT);
  // A view change that needs tiles: the ones ahead are cancelled and wait.
  v.applySlideView({ ...v.getSlideView(), scale: 2, centerX: 100, centerY: 100 });
  assert.equal(v._aheadForTest.inflight, 0);
  assert.equal(v._aheadForTest.cancelled, inflight);
  assert.equal(cancelled.length >= inflight, true);
  // Once A is drawn again, B's go on, and close() cancels them (what arrived stays for open()).
  await h.flush(1);
  for (let i = 0; i < 20 && !v._aheadForTest.inflight; i++) await h.flush(1);
  assert.ok(v._aheadForTest.inflight > 0);
  const before = cancelled.length;
  v.close();
  assert.ok(cancelled.length > before);
  assert.equal(v._aheadForTest.inflight, 0);
  assert.equal(v._aheadForTest.slides.length, 1);
  // Another list: B is dropped, its tiles deleted from the cache.
  const keys = [...v._aheadKeys];
  v.setAhead([h.series("C")]);
  assert.deepEqual(v._aheadForTest.slides.map((s) => s.series), ["C"]);
  assert.ok(keys.every((key) => !h.cache.has(key)));
  v.setAhead([]);
  assert.equal(v._aheadForTest.slides.length, 0);
});

test("a context loss drops what was loaded ahead; the layout answer stays", async () => {
  const h = harness();
  const { v } = h;
  v.setAhead([h.series("B")]);
  const opening = v.open(h.series("A"));
  await h.flush(1);
  await opening;
  await h.flush();
  assert.ok(v._aheadForTest.slides[0].tiles > 0);
  v._onLayerContextLost();
  assert.equal(v._aheadKeys.size, 0);
  assert.equal(v._aheadForTest.slides[0].tiles, 0);
  assert.equal(v._aheadForTest.slides[0].layout, true);
});
