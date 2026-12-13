const test = require("node:test");
const assert = require("node:assert/strict");
const K = require("../src/viewer/viewport-kinds.js");
test("slide offers pan/zoom, measurements, transform and key image, never MPR, cine or tiles", () => {
  for (const id of ["btn-tool-zoom-group", "btn-tool-pan", "btn-zoom-fit", "btn-zoom-native-100", "btn-tool-measure-group", "btn-transform-select", "btn-tool-window-group", "key-image"]) assert.ok(K.TOOLS_BY_KIND.slide.has(id), id);
  for (const id of ["btn-mpr-select", "btn-tool-mpr", "btn-tool-crosshair-group", "multiframe-controls", "btn-save-movie", "btn-tool-scroll", "btn-tool-histogram"]) assert.ok(!K.TOOLS_BY_KIND.slide.has(id), id);
});
test("tiles keep the stack's tools except MPR/3D, crosshair, cine, histogram and single-image saves", () => {
  for (const id of K.TOOLS_BY_KIND.tiles) assert.ok(K.TOOLS_BY_KIND.stack.has(id), id);
  for (const id of ["btn-mpr-select", "btn-tool-mpr", "btn-tool-crosshair-group", "btn-save-movie", "btn-tool-histogram", "btn-save-image", "btn-save-image-dicom"]) assert.ok(!K.TOOLS_BY_KIND.tiles.has(id), id);
});
test("a shortcut for a hidden tool is not allowed; unknown keys are", () => {
  assert.equal(K.shortcutAllowed("slide", "s"), false);
  assert.equal(K.shortcutAllowed("slide", "z"), true);
  assert.equal(K.shortcutAllowed("slide", "x"), true); // rect ROI: measure group applies
  assert.equal(K.shortcutAllowed("slide", "o"), false); // cobb is not a slide tool
  assert.equal(K.shortcutAllowed("stack", "q"), true);
});
test("a slide offers length, angle and area tools only; stack and tiles every measuring tool", () => {
  const slide = [...K.TOOLS_BY_KIND.slide].filter((id) => id.startsWith("measure:")).sort();
  assert.deepEqual(slide, ["measure:angle", "measure:ellipse", "measure:freehand", "measure:length", "measure:rect"]);
  const all = Object.keys(require("../src/viewer/measurements.js").TOOLS).map((t) => `measure:${t}`).sort();
  for (const kind of ["stack", "tiles"]) assert.deepEqual([...K.TOOLS_BY_KIND[kind]].filter((id) => id.startsWith("measure:")).sort(), all, kind);
});
test("every measuring key and every kind is covered; document and 3D have no measuring, scroll or pan shortcut where hidden", () => {
  assert.deepEqual([...K.KINDS], ["stack", "tiles", "slide", "mpr", "3d", "document"]);
  for (const [key, id] of Object.entries(K.SHORTCUT_CONTROL)) assert.ok(typeof id === "string" && id, key);
  assert.equal(K.shortcutAllowed("document", "w"), false);
  assert.equal(K.shortcutAllowed("3d", "m"), false);
  assert.equal(K.shortcutAllowed("3d", "v"), true);
  assert.equal(K.shortcutAllowed("tiles", "v"), false);
  assert.equal(K.shortcutAllowed("slide", "k"), true);
  assert.equal(K.shortcutAllowed("mpr", "k"), false);
});
test("viewportKindOf reads the controller's modes", () => {
  const mpr = (active, vol) => ({ mprController: { active }, _isVolumeRendering: () => vol, isImageSelectionActive: () => true });
  assert.equal(K.viewportKindOf({ slideViewport: { active: true }, isImageSelectionActive: () => true }), "slide");
  assert.equal(K.viewportKindOf({ tileMode: { active: true }, isImageSelectionActive: () => true }), "tiles");
  assert.equal(K.viewportKindOf(mpr(true, false)), "mpr");
  assert.equal(K.viewportKindOf(mpr(true, true)), "3d");
  assert.equal(K.viewportKindOf(mpr(false, false)), "stack");
  assert.equal(K.viewportKindOf({ isImageSelectionActive: () => false }), "document");
});
