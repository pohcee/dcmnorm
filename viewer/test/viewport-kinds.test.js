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
test("a slide offers every measuring tool but Cobb, Count among them; stack and tiles every one but Count", () => {
  const slide = [...K.TOOLS_BY_KIND.slide].filter((id) => id.startsWith("measure:")).sort();
  assert.deepEqual(slide, ["measure:angle", "measure:arrow", "measure:count", "measure:ellipse", "measure:freehand", "measure:length", "measure:polygon", "measure:rect", "measure:text"]);
  const all = Object.keys(require("../src/viewer/measurements.js").TOOLS).filter((t) => t !== "count").map((t) => `measure:${t}`).sort();
  for (const kind of ["stack", "tiles", "mpr"]) assert.deepEqual([...K.TOOLS_BY_KIND[kind]].filter((id) => id.startsWith("measure:")).sort(), all, kind);
  assert.equal(K.shortcutAllowed("slide", "d"), true);
  assert.equal(K.shortcutAllowed("stack", "d"), false);
  assert.equal(K.shortcutAllowed("stack", "u"), true);
  assert.equal(K.shortcutAllowed("slide", "o"), false);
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
test("of the documents only a PDF zooms and pans; it has no other tool of an image", () => {
  const pdf = K.kindOptionsOf({ isPdfSelected: () => true });
  for (const key of ["z", "p"]) {
    assert.equal(K.shortcutAllowed("document", key), false);
    assert.equal(K.shortcutAllowed("document", key, pdf), true);
  }
  for (const key of ["w", "m", "k", "a"]) assert.equal(K.shortcutAllowed("document", key, pdf), false);
  assert.equal(K.toolFallback("document", "zoom", pdf), "zoom");
  assert.equal(K.toolFallback("document", "zoom", K.kindOptionsOf({ isPdfSelected: () => false })), "scroll");
});
test("viewportKindOf reads the controller's modes", () => {
  const mpr = (active, vol) => ({ mprController: { active }, _isVolumeRendering: () => vol, isImageSelectionActive: () => true });
  assert.equal(K.viewportKindOf({ slideViewport: { active: true }, isImageSelectionActive: () => true }), "slide");
  assert.equal(K.viewportKindOf({ tileMode: { active: true }, isImageSelectionActive: () => true }), "tiles");
  assert.equal(K.viewportKindOf(mpr(true, false)), "mpr");
  assert.equal(K.viewportKindOf(mpr(true, true)), "3d");
  assert.equal(K.viewportKindOf(mpr(false, false)), "stack");
  assert.equal(K.viewportKindOf({ isImageSelectionActive: () => false }), "document");
  // No active pane: a document's rules, so a measuring or W/L key does nothing.
  assert.equal(K.viewportKindOf(null), "document");
  assert.equal(K.viewportKindOf(undefined), "document");
  assert.equal(K.shortcutAllowed(K.viewportKindOf(null), "m"), false);
});

test("every SHORTCUT_CONTROL value is a toolbar control, a measuring tool of DVMeasurements.TOOL_KEYS, key-image, fusion, image or slide navigation", () => {
  const M = require("../src/viewer/measurements.js");
  const measuring = new Set(Object.values(M.TOOL_KEYS).map((tool) => `measure:${tool}`));
  for (const [key, id] of Object.entries(K.SHORTCUT_CONTROL)) {
    assert.ok(K.TOOLBAR_CONTROLS.includes(id) || measuring.has(id) || ["key-image", "fusion-keys"].includes(id) || id === "image-nav" || id === "slide-nav", `${key} -> ${id}`);
  }
  for (const [key, tool] of Object.entries(M.TOOL_KEYS)) assert.equal(K.SHORTCUT_CONTROL[key], `measure:${tool}`, key);
});
test("the slide tray's previous / next keys (, and .) are a slide's only", () => {
  for (const key of [",", "."]) {
    assert.equal(K.shortcutAllowed("slide", key), true, key);
    for (const kind of ["stack", "tiles", "mpr", "3d", "document"]) assert.equal(K.shortcutAllowed(kind, key), false, `${kind} ${key}`);
  }
});
test("frame and instance navigation (arrows, Page Up/Down, Home/End and the four steppers) is not a slide's; series navigation is", () => {
  for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End"]) {
    assert.equal(K.shortcutAllowed("slide", key), false, key);
    for (const kind of ["stack", "tiles", "mpr", "3d", "document"]) assert.equal(K.shortcutAllowed(kind, key), true, `${kind} ${key}`);
  }
  // Shift+Up/Down changes series: allowed on a slide (the grid names the key "shift+ArrowUp").
  assert.equal(K.shortcutAllowed("slide", "shift+ArrowUp"), true);
  assert.equal(K.shortcutAllowed("slide", "shift+ArrowDown"), true);
  assert.equal(K.controlAllowed("slide", "image-nav"), false);
  assert.equal(K.controlAllowed("stack", "image-nav"), true);
  // The steppers are hidden on a slide and come back on a stack; the series steppers stay.
  const ids = ["btn-nav-series-prev", "btn-nav-instance-prev", "btn-nav-frame-prev", "btn-nav-frame-next", "btn-nav-instance-next", "btn-nav-series-next"];
  const els = new Map([...K.TOOLBAR_CONTROLS, ...ids].map((id) => [id, { id, style: { display: "" }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, hasAttribute(k) { return k in this.attrs; }, getAttribute(k) { return k === "id" ? id : (k in this.attrs ? this.attrs[k] : null); } }]));
  const doc = { getElementById: (id) => els.get(id) || null, querySelectorAll: () => [] };
  K.applyToolbarKind(doc, "slide");
  assert.deepEqual(ids.filter((id) => els.get(id).style.display === "none"), ["btn-nav-instance-prev", "btn-nav-frame-prev", "btn-nav-frame-next", "btn-nav-instance-next"]);
  assert.ok(K.isKindControl(els.get("btn-nav-frame-next")));
  K.applyToolbarKind(doc, "stack");
  assert.deepEqual(ids.filter((id) => els.get(id).style.display === "none"), []);
});
test("window, auto window, presets and link-group keys follow their controls", () => {
  assert.equal(K.shortcutAllowed("slide", "l"), true); // a slide links with other slides
  assert.equal(K.shortcutAllowed("document", "a"), false);
  assert.equal(K.shortcutAllowed("document", "5"), false);
  assert.equal(K.shortcutAllowed("stack", "0"), true);
  assert.equal(K.shortcutAllowed("tiles", "l"), true);
  assert.equal(K.shortcutAllowed("slide", "a"), true);
});
test("every letter and digit key the viewport-grid handler recognises has a SHORTCUT_CONTROL entry", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(require.resolve("../src/viewer/viewport-grid.js"), "utf8");
  const start = src.indexOf("_wireKeyboardShortcuts()");
  const end = src.indexOf("get activeController()");
  assert.ok(start >= 0, "the handler's start anchor is found");
  assert.ok(end > start, "the handler's end anchor is found after its start");
  const handler = src.slice(start, end);
  const keys = new Set();
  const hotkeys = handler.match(/const TOOL_HOTKEYS = \{([^}]*)\}/);
  assert.ok(hotkeys, "TOOL_HOTKEYS found");
  for (const m of hotkeys[1].matchAll(/^\s*(\w+):/gm)) keys.add(m[1]);
  // Every key the handler compares, single characters and named keys alike (either quote, with or without
  // toLowerCase()). Delete, Backspace and Escape edit the selected measurement; they stand for no toolbar control.
  const NOT_A_CONTROL = new Set(["delete", "backspace", "escape"]);
  const add = (key) => { if (!NOT_A_CONTROL.has(key.toLowerCase())) keys.add(key.toLowerCase()); };
  for (const m of handler.matchAll(/event\.key(?:\.toLowerCase\(\))?\s*===\s*["']([^"']+)["']/g)) add(m[1]);
  for (const m of handler.matchAll(/case\s+["']([^"']+)["']\s*:/g)) add(m[1]);
  if (/event\.key >= "0" && event\.key <= "9"/.test(handler)) "0123456789".split("").forEach((d) => keys.add(d));
  for (const key of "wspczlakv") assert.ok(keys.has(key), `the handler parse found ${key}`);
  assert.ok(keys.has("5"), "the handler parse found the digits");
  for (const key of ["pageup", "arrowleft", "home"]) assert.ok(keys.has(key), `the handler parse found ${key}`);
  // PaneFusion.handleKey (fusion.js) is called from the handler: its keys are mapped too. The whole method, from its
  // signature to the next static method; both anchors must be found.
  const fusion = fs.readFileSync(require.resolve("../src/viewer/fusion.js"), "utf8");
  const fusionStart = fusion.indexOf("static handleKey(");
  const fusionEnd = fusion.indexOf("\n  static ", fusionStart + 1);
  assert.ok(fusionStart >= 0, "PaneFusion.handleKey is found");
  assert.ok(fusionEnd > fusionStart, "the end of PaneFusion.handleKey is found");
  const handleKey = fusion.slice(fusionStart, fusionEnd);
  const fusionKeys = [...handleKey.matchAll(/key\s*===\s*["']([^"']+)["']/g)].map((m) => m[1].toLowerCase());
  for (const key of ["h", "[", "]"]) assert.ok(fusionKeys.includes(key), `the fusion parse found ${key}`);
  fusionKeys.forEach(add);
  for (const key of keys) assert.ok(K.SHORTCUT_CONTROL[key], `key ${key} is in the handler but not in SHORTCUT_CONTROL`);
});

// A fake document: the toolbar controls as elements with an inline style and attributes, and the measure submenu's
// [data-measure-tool=x] buttons for querySelectorAll.
function fakeToolbar() {
  const make = (id) => ({ id, style: { display: "" }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, hasAttribute(k) { return k in this.attrs; }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; } });
  const els = new Map(K.TOOLBAR_CONTROLS.map((id) => [id, make(id)]));
  const measure = new Map(["length", "angle", "cobb", "ellipse", "rect", "freehand", "polygon", "arrow", "text", "count"].map((tool) => {
    const el = make(`measure-${tool}`);
    el.attrs["data-measure-tool"] = tool;
    return [tool, el];
  }));
  const doc = { getElementById: (id) => els.get(id) || null, querySelectorAll: (sel) => (sel === "[data-measure-tool]" ? [...measure.values()] : []) };
  return { els, measure, doc };
}
test("applyToolbarKind hides what a kind can't use and restores only what it hid", () => {
  const els = new Map(K.TOOLBAR_CONTROLS.map((id) => [id, { id, style: { display: "" }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, hasAttribute(k) { return k in this.attrs; } }]));
  els.get("btn-tool-histogram").style.display = "none"; // today's paint hid it for its own reason
  const doc = { getElementById: (id) => els.get(id) || null, querySelectorAll: () => [] };
  K.applyToolbarKind(doc, "slide");
  assert.equal(els.get("btn-mpr-select").style.display, "none");
  assert.equal(els.get("btn-tool-pan").style.display, "");
  K.applyToolbarKind(doc, "stack");
  assert.equal(els.get("btn-mpr-select").style.display, "");
  assert.equal(els.get("btn-tool-histogram").style.display, "none"); // not ours to show
  assert.equal(els.get("btn-tool-histogram").hasAttribute("data-kind-hidden"), false, "only what the call hid is marked");
});
test("window/level is hidden on a colour slide and shown on a monochrome one", () => {
  const els = new Map(K.TOOLBAR_CONTROLS.map((id) => [id, { id, style: { display: "" }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, hasAttribute(k) { return k in this.attrs; } }]));
  const doc = { getElementById: (id) => els.get(id) || null, querySelectorAll: () => [] };
  K.applyToolbarKind(doc, "slide", { monochrome: false });
  assert.equal(els.get("btn-tool-window-group").style.display, "none");
  K.applyToolbarKind(doc, "slide", { monochrome: true });
  assert.equal(els.get("btn-tool-window-group").style.display, "");
});
test("the measure submenu's tools a kind can't use are hidden and come back", () => {
  const { measure, doc } = fakeToolbar();
  measure.get("text").style.display = "none"; // hidden for another reason: left alone
  K.applyToolbarKind(doc, "slide");
  assert.equal(measure.get("cobb").style.display, "none");
  for (const tool of ["length", "angle", "ellipse", "rect", "freehand", "polygon", "arrow", "count"]) assert.equal(measure.get(tool).style.display, "", tool);
  assert.equal(measure.get("text").hasAttribute("data-kind-hidden"), false);
  K.applyToolbarKind(doc, "stack");
  for (const tool of ["cobb", "arrow", "length", "polygon"]) assert.equal(measure.get(tool).style.display, "", tool);
  assert.equal(measure.get("count").style.display, "none");
  assert.equal(measure.get("text").style.display, "none");
});
test("applying the same kind twice changes nothing and a missing control is skipped", () => {
  const { els, doc } = fakeToolbar();
  els.delete("btn-save-movie");
  K.applyToolbarKind(doc, "document");
  const once = [...els.values()].map((e) => [e.id, e.style.display, e.hasAttribute("data-kind-hidden")]);
  K.applyToolbarKind(doc, "document");
  assert.deepEqual([...els.values()].map((e) => [e.id, e.style.display, e.hasAttribute("data-kind-hidden")]), once);
  assert.equal(els.get("btn-tool-zoom-group").style.display, "none");
});
test("an active tool that is hidden for the kind falls back", () => {
  assert.equal(K.toolFallback("slide", "scroll"), "pan");
  assert.equal(K.toolFallback("slide", "zoom"), "zoom");
  assert.equal(K.toolFallback("stack", "scroll"), "scroll");
  assert.equal(K.toolFallback("slide", "measure-cobb"), "pan");
  assert.equal(K.toolFallback("slide", "measure-length"), "measure-length");
  assert.equal(K.toolFallback("slide", "window"), "window");
  assert.equal(K.toolFallback("slide", "window", { monochrome: false }), "pan");
  assert.equal(K.toolFallback("document", "window"), "scroll");
  assert.equal(K.toolFallback("stack", "browse"), "browse"); // not a tool of the table
});
test("a control hidden by the kind and shown again by the page is hidden again; clearToolbarKind restores what was hidden", () => {
  const { els, doc } = fakeToolbar();
  K.applyToolbarKind(doc, "slide");
  els.get("btn-tool-scroll").style.display = "block"; // the page's paint showed it again
  K.applyToolbarKind(doc, "slide");
  assert.equal(els.get("btn-tool-scroll").style.display, "none");
  K.clearToolbarKind(doc);
  assert.equal(els.get("btn-tool-scroll").style.display, "block", "the display it had when hidden");
  assert.equal([...els.values()].filter((e) => e.hasAttribute("data-kind-hidden")).length, 0);
});
test("kindOptionsOf: monochrome is false only for a pane showing a colour slide", () => {
  assert.deepEqual(K.kindOptionsOf(null), { monochrome: true, pdf: false });
  assert.deepEqual(K.kindOptionsOf({ slideViewport: { active: true, monochrome: false } }), { monochrome: false, pdf: false });
  assert.deepEqual(K.kindOptionsOf({ slideViewport: { active: true, monochrome: true } }), { monochrome: true, pdf: false });
  assert.deepEqual(K.kindOptionsOf({ slideViewport: { active: false, monochrome: false } }), { monochrome: true, pdf: false });
});
test("isKindControl: a toolbar control or a measure button, nothing else", () => {
  const el = (attrs) => ({ getAttribute: (k) => (k in attrs ? attrs[k] : null) });
  assert.equal(K.isKindControl(el({ id: "btn-tool-scroll" })), true);
  assert.equal(K.isKindControl(el({ "data-measure-tool": "cobb" })), true);
  assert.equal(K.isKindControl(el({ id: "viewer-zoom-range" })), false);
  assert.equal(K.isKindControl(null), false);
});
test("a selected slide whose layout is loading or failed is still the slide kind: no stack tools, L for its link group", () => {
  const failed = { slideViewport: { active: false }, selectedSeries: { slide: { levels: [{}] } }, isImageSelectionActive: () => true };
  assert.equal(K.viewportKindOf(failed), "slide");
  assert.equal(K.shortcutAllowed(K.viewportKindOf(failed), "s"), false);
  assert.equal(K.shortcutAllowed(K.viewportKindOf(failed), "l"), true);
  // A series of only a LABEL and an OVERVIEW (no level) is not opened as a slide.
  assert.equal(K.viewportKindOf({ selectedSeries: { slide: { levels: [] } }, isImageSelectionActive: () => false }), "document");
});
test("tiles are exactly the stack's tools minus MPR/3D, crosshair, cine, histogram, single-image saves and the keys of a fused series", () => {
  const excluded = ["btn-mpr-select", "btn-tool-crosshair-group", "multiframe-controls", "btn-save-movie", "btn-tool-histogram", "btn-save-image", "btn-save-image-dicom", "fusion-keys"];
  const want = [...K.TOOLS_BY_KIND.stack].filter((id) => !excluded.includes(id)).sort();
  assert.deepEqual([...K.TOOLS_BY_KIND.tiles].sort(), want);
});
