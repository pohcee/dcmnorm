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

test("every SHORTCUT_CONTROL value is a toolbar control, a measuring tool of DVMeasurements.TOOL_KEYS, or key-image", () => {
  const M = require("../src/viewer/measurements.js");
  const measuring = new Set(Object.values(M.TOOL_KEYS).map((tool) => `measure:${tool}`));
  for (const [key, id] of Object.entries(K.SHORTCUT_CONTROL)) {
    assert.ok(K.TOOLBAR_CONTROLS.includes(id) || measuring.has(id) || id === "key-image", `${key} -> ${id}`);
  }
  for (const [key, tool] of Object.entries(M.TOOL_KEYS)) assert.equal(K.SHORTCUT_CONTROL[key], `measure:${tool}`, key);
});
test("window, auto window, presets and link-group keys follow their controls", () => {
  assert.equal(K.shortcutAllowed("slide", "l"), false);
  assert.equal(K.shortcutAllowed("document", "a"), false);
  assert.equal(K.shortcutAllowed("document", "5"), false);
  assert.equal(K.shortcutAllowed("stack", "0"), true);
  assert.equal(K.shortcutAllowed("tiles", "l"), true);
  assert.equal(K.shortcutAllowed("slide", "a"), true);
});
test("every letter and digit key the viewport-grid handler recognises has a SHORTCUT_CONTROL entry", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(require.resolve("../src/viewer/viewport-grid.js"), "utf8");
  const handler = src.slice(src.indexOf("_wireKeyboardShortcuts()"), src.indexOf("get activeController()"));
  const keys = new Set();
  const hotkeys = handler.match(/const TOOL_HOTKEYS = \{([^}]*)\}/);
  assert.ok(hotkeys, "TOOL_HOTKEYS found");
  for (const m of hotkeys[1].matchAll(/^\s*(\w+):/gm)) keys.add(m[1]);
  for (const m of handler.matchAll(/event\.key\.toLowerCase\(\) === "(\w)"/g)) keys.add(m[1]);
  if (/event\.key >= "0" && event\.key <= "9"/.test(handler)) "0123456789".split("").forEach((d) => keys.add(d));
  for (const key of "wspczlakv") assert.ok(keys.has(key), `the handler parse found ${key}`);
  assert.ok(keys.has("5"), "the handler parse found the digits");
  // PaneFusion.handleKey (fusion.js) is called from the handler: its keys are mapped too.
  const fusion = fs.readFileSync(require.resolve("../src/viewer/fusion.js"), "utf8");
  const handleKey = fusion.slice(fusion.indexOf("key === \"h\""), fusion.indexOf("key === \"h\"") + 400);
  for (const m of handleKey.matchAll(/key === "(.)"/g)) keys.add(m[1].toLowerCase());
  for (const key of keys) assert.ok(K.SHORTCUT_CONTROL[key], `key ${key} is in the handler but not in SHORTCUT_CONTROL`);
});
