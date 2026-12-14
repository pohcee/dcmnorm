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
