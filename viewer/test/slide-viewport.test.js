// SlideViewport (src/viewer/slide-viewport.js) without a page: the level it chooses and the tile counts it reads.
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../src/viewer/slide-model.js");
const V = require("../src/viewer/slide-viewport.js");

globalThis.DVSlideModel = M;

const level = (sop, columns, rows, tile) => ({ level: { sopInstanceUid: sop, totalColumns: columns, totalRows: rows, tileColumns: tile, tileRows: tile,
  focalPlanes: 1, opticalPaths: 1, samplesPerPixel: 3, imageType: ["ORIGINAL", "PRIMARY", "VOLUME"] },
  tiles: { kind: "full", tilesAcross: Math.ceil(columns / tile), tilesDown: Math.ceil(rows / tile) } });
// Levels 1, 1/2 and 1/4 of a 4000 x 3000 slide.
const slide = () => M.buildSlide({ levels: [level("l0", 4000, 3000, 256), level("l1", 2000, 1500, 256), level("l2", 1000, 750, 256)], extras: [], opticalPaths: [] });

// A viewport over a window with this devicePixelRatio, the slide open at `scale` CSS px per base px.
function viewport(dpr, scale) {
  const win = { devicePixelRatio: dpr };
  const canvas = { ownerDocument: { defaultView: win }, classList: { add() {}, remove() {} } };
  const v = new V.SlideViewport({ controller: null, area: null, canvas, source: null, cache: null });
  v._slide = slide();
  v._camera = { centerX: 2000, centerY: 1500, scale, rotation: 0, flipH: false, flipV: false };
  return v;
}

test("the level is chosen per device pixel: on a DPR 2 screen 1:1 is the base level", () => {
  // 1:1 is one base pixel per device pixel: 0.5 CSS px per base px on DPR 2.
  assert.equal(viewport(2, 0.5).levelIndex, 0);
  assert.equal(viewport(1, 1).levelIndex, 0);
  // Half of 1:1: the 1/2 level's pixels are one device pixel each.
  assert.equal(viewport(2, 0.25).levelIndex, 1);
  assert.equal(viewport(1, 0.5).levelIndex, 1);
  // The magnification number stays per CSS px (it does not change with the screen's DPR).
  const a = viewport(2, 0.5);
  assert.equal(a.nativeScale, 0.5);
});

test("tilesAcross / tilesDown come from slide-model and the viewport counts tiles with them", () => {
  const s = slide();
  assert.equal(M.tilesAcross(s.levels[0]), 16);
  assert.equal(M.tilesDown(s.levels[0]), 12);
  const sparse = { columns: 1000, rows: 750, tileWidth: 256, tileHeight: 256, tiles: { kind: "sparse" } };
  assert.equal(M.tilesAcross(sparse), 4);
  assert.equal(M.tilesDown(sparse), 3);
  const v = viewport(1, 1);
  assert.equal(v._tileCount(s.levels[2]), M.tilesAcross(s.levels[2]) * M.tilesDown(s.levels[2]));
});

test("a fine level zoomed far out never lists more than MAX_VIEW_TILES tiles: a coarser level is drawn, else the centre", () => {
  // 100,000 x 100,000 at 256 px tiles (391 x 391 = 152,881 tiles), shown fitted in a 1000 x 1000 CSS px pane.
  const huge = (levels) => M.buildSlide({ levels, extras: [], opticalPaths: [] });
  const make = (s) => {
    const win = { devicePixelRatio: 1 };
    const canvas = { ownerDocument: { defaultView: win }, classList: { add() {}, remove() {} }, clientWidth: 1000, clientHeight: 1000 };
    const v = new V.SlideViewport({ controller: null, area: null, canvas, source: null, cache: null });
    v._slide = s;
    v._camera = { centerX: 50000, centerY: 50000, scale: 0.01, rotation: 0, flipH: false, flipV: false };
    return v;
  };
  const view = M.viewRect({ centerX: 50000, centerY: 50000, scale: 0.01, rotation: 0, flipH: false, flipV: false }, 1000, 1000);
  // Pinned base with a coarser level: the coarser level is drawn.
  const pyramid = huge([level("l0", 100000, 100000, 256), level("l1", 25000, 25000, 256), level("l2", 6250, 6250, 256)]);
  const v = make(pyramid);
  v._pinned = 0;
  assert.ok(M.viewCellCount(pyramid.levels[0], view) > V.SlideViewport.MAX_VIEW_TILES);
  assert.equal(v.levelIndex, 2); // l1 has 98 x 98 = 9604 tiles in view; l2, 25 x 25
  // One level only: it stays, and only the part about the centre is listed.
  const single = huge([level("l0", 100000, 100000, 256)]);
  assert.equal(make(single).levelIndex, 0);
  const bounded = M.boundedView(single.levels[0], view, V.SlideViewport.MAX_VIEW_TILES);
  const tiles = M.visibleTiles(single, 0, bounded, 0, 0);
  assert.ok(tiles.length > 0 && tiles.length <= V.SlideViewport.MAX_VIEW_TILES, String(tiles.length));
  const cx = bounded.x + bounded.w / 2;
  const cy = bounded.y + bounded.h / 2;
  assert.ok(Math.abs(cx - 50000) < 1 && Math.abs(cy - 50000) < 1);
  // A view that fits is returned as it is.
  assert.equal(M.boundedView(pyramid.levels[2], view, V.SlideViewport.MAX_VIEW_TILES), view);
});

test("the tiles a view lists are bounded by MAX_VIEW_TILES even when a sparse level stacks frames on few cells", () => {
  const frames = Array.from({ length: 2048 }, (_, i) => ({ frame: i, columnPx: i, rowPx: 0, focalPlane: 0, opticalPath: 0 }));
  const s = M.buildSlide({ levels: [{ ...level("st", 2304, 256, 256), tiles: { kind: "sparse", frames } }], extras: [], opticalPaths: [] });
  const win = { devicePixelRatio: 1 };
  const canvas = { ownerDocument: { defaultView: win }, classList: { add() {}, remove() {} } };
  const v = new V.SlideViewport({ controller: null, area: null, canvas, source: null, cache: null });
  v._slide = s;
  const tiles = v._viewTiles(0, { x: 0, y: 0, w: 2304, h: 256 });
  assert.equal(tiles.length, V.SlideViewport.MAX_VIEW_TILES);
  assert.equal(tiles.at(-1).frame, 2047);
});

test("a slide's measurements stay in the store whatever ends a pane's load: cancelled, superseded, failed or opened", async () => {
  const { MeasurementOverlay } = require("../src/viewer/measurements.js");
  const layout = { levels: [level("T", 8000, 6000, 256), level("S", 4000, 3000, 256)], extras: [], opticalPaths: [] };
  const seriesOf = (sop, study) => ({ seriesInstanceUID: "SER-" + sop, instances: [{ studyInstanceUID: study, sopInstanceUID: sop }],
    slide: { levels: [{ sopInstanceUID: sop, studyInstanceUID: study }], members: [], label: null, overview: null } });
  const removed = [];
  let cleared = 0;
  const records = [{ id: "m1", space: "slide", sopUid: "S", studyUid: "ST" }];
  const store = { list: ({ studyUid }) => records.filter((r) => r.studyUid === studyUid), remove: (id) => removed.push(id) };
  const overlayOf = (controller) => Object.assign(Object.create(MeasurementOverlay.prototype), {
    c: controller, store: () => store, _closeTextInput() { cleared += 1; },
  });
  const pending = [];
  const source = {
    wsRequest() { let settle; const p = new Promise((resolve, reject) => { settle = { resolve, reject }; }); p.requestId = "r" + pending.length; pending.push(settle); return p; },
    cancel() {},
  };
  const win = { devicePixelRatio: 1, cancelAnimationFrame() {} };
  const canvas = { ownerDocument: { defaultView: win }, classList: { add() {}, remove() {} } };
  const controller = {};
  const v = new V.SlideViewport({ controller, area: null, canvas, source, cache: null });
  Object.assign(v, { _ensureLayer() {}, _attach() {}, _detach() {}, _viewChanged() {}, _cssSize: () => ({ width: 400, height: 300 }) });
  controller.slideViewport = v;
  controller.measureOverlay = overlayOf(controller);
  const series = seriesOf("S", "ST");
  controller.selectedSeries = series;
  v.open(series);
  v.close();
  const other = seriesOf("T", "ST");
  v.open(series);
  v.open(other);
  v.close();
  const failed = v.open(series);
  pending.at(-1).reject(new Error("layout failed"));
  await assert.rejects(failed);
  const opened = v.open(series);
  pending.at(-1).resolve({ layout });
  assert.equal(await opened, true);
  assert.equal(v.slide.base.sop, "T");
  v.close();
  assert.deepEqual(removed, [], "nothing is removed from the store");
  assert.ok(cleared >= 4, "each end dropped what was half drawn");
});
