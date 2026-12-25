const test = require("node:test");
const assert = require("node:assert/strict");
const CM = require("../src/viewer/viewport-context-menu.js");

test("slideLevelItems: Auto plus one item per level, the pinned one checked", () => {
  const state = { slide: { levels: [{ scaleX: 1 }, { scaleX: 4 }, { scaleX: 16 }], pinnedLevel: 1 } };
  const items = CM.slideLevelItems(state);
  assert.deepEqual(items.map((i) => i.label), ["Auto", "Level 1 (1/1)", "Level 2 (1/4)", "Level 3 (1/16)"]);
  assert.deepEqual(items.map((i) => !!i.checked), [false, false, true, false]);
  assert.deepEqual(items[0].action, { run: "slidePinLevel", level: null });
  assert.deepEqual(items[3].action, { run: "slidePinLevel", level: 2 });
});

test("slideLevelItems: Auto is checked while no level is pinned; a level that is not a power of two shows its own ratio", () => {
  const items = CM.slideLevelItems({ slide: { levels: [{ scaleX: 1 }, { scaleX: 3.9894 }], pinnedLevel: null } });
  assert.deepEqual(items.map((i) => !!i.checked), [true, false, false]);
  assert.equal(items[2].label, "Level 2 (1/3.99)");
  assert.deepEqual(CM.slideLevelItems({}), []);
});

test("focal plane and optical path menus exist only when there is more than one", () => {
  assert.deepEqual(CM.slideFocalItems({ slide: { focalPlanes: 1 } }), []);
  assert.equal(CM.slideFocalItems({ slide: { focalPlanes: 2, focalPlane: 0 } }).length, 2);
  assert.deepEqual(CM.slidePathItems({ slide: { opticalPaths: [{ identifier: "1" }] } }), []);
});

test("focal plane and optical path items carry their index and check the selected one", () => {
  const focal = CM.slideFocalItems({ slide: { focalPlanes: 3, focalPlane: 2 } });
  assert.deepEqual(focal.map((i) => i.label), ["Focal plane 1/3", "Focal plane 2/3", "Focal plane 3/3"]);
  assert.deepEqual(focal.map((i) => !!i.checked), [false, false, true]);
  assert.deepEqual(focal[1].action, { run: "slideFocalPlane", index: 1 });
  const paths = CM.slidePathItems({ slide: { opticalPaths: [{ identifier: "1" }, { identifier: "2", description: "Fluorescence" }], opticalPath: 1 } });
  assert.deepEqual(paths.map((i) => i.label), ["Optical path 1", "Optical path 2: Fluorescence"]);
  assert.deepEqual(paths.map((i) => !!i.checked), [false, true]);
  assert.deepEqual(paths[0].action, { run: "slideOpticalPath", index: 0 });
});

test("onlyItems serves the three slide HUD menus", () => {
  const state = { slide: { levels: [{ scaleX: 1 }], pinnedLevel: null, focalPlanes: 2, focalPlane: 0, opticalPaths: [{ identifier: "1" }, { identifier: "2" }], opticalPath: 0 } };
  assert.equal(CM.onlyItems("slideLevel", state).length, 2);
  assert.equal(CM.onlyItems("slideFocal", state).length, 2);
  assert.equal(CM.onlyItems("slidePath", state).length, 2);
});

test("slide menu items are checkboxes like every other ticked list in the menu", () => {
  const state = { slide: { levels: [{ scaleX: 1 }, { scaleX: 4 }], pinnedLevel: 0, focalPlanes: 2, focalPlane: 1, opticalPaths: [{ identifier: "1" }, { identifier: "2" }], opticalPath: 0 } };
  for (const only of ["slideLevel", "slideFocal", "slidePath"]) {
    for (const i of CM.onlyItems(only, state)) assert.equal(i.checkable, true, `${only} ${i.label}`);
  }
});

test("a colour slide's pane menu offers Invert on its own, ticked from the slide; a monochrome one keeps it under Window/level", () => {
  const flat = (items) => items.flatMap((i) => (i.items ? flat(i.items) : [i]));
  const slide = { levels: [{ scaleX: 1 }], pinnedLevel: null, focalPlanes: 1, focalPlane: 0, opticalPaths: [{ identifier: "1" }], opticalPath: 0 };
  const colour = { imageActive: true, controls: {}, slide, windowLevel: { presets: [], activeIndex: -1, invert: true, hasWindow: false } };
  const top = CM.buildItems(colour);
  const invert = flat(top).filter((i) => i.action && i.action.run === "invert");
  assert.equal(invert.length, 1);
  assert.equal(invert[0].checked, true);
  assert.equal(invert[0].disabled, false);
  assert.ok(!top.some((i) => i.id === "window-level"));
  const mono = { ...colour, windowLevel: { ...colour.windowLevel, hasWindow: true } };
  assert.equal(flat(CM.buildItems(mono)).filter((i) => i.action && i.action.run === "invert").length, 1);
  assert.ok(CM.buildItems(mono).some((i) => i.id === "window-level"));
});

test("slideTrayItems: previous / next (disabled at the ends), every slide with the shown one ticked, and the tray", () => {
  const tray = (current, shown = true) => ({ slide: { levels: [{ scaleX: 1 }], tray: { shown, slides: [
    { seriesIndex: 0, text: "Part A · H&E", current: current === 0 },
    { seriesIndex: 2, text: "B1 · Ki-67 antibody", current: current === 1 },
  ] } } });
  const items = CM.slideTrayItems(tray(0));
  const ids = items.map((x) => x.id || x.type);
  assert.deepEqual(ids, ["slide-prev", "slide-next", "separator", "slide-open-0", "slide-open-1", "separator", "slide-tray"]);
  assert.equal(items[0].disabled, true);
  assert.equal(items[1].disabled, false);
  assert.deepEqual(items[1].action, { run: "slideStep", delta: 1 });
  assert.equal(items[1].key, ".");
  assert.deepEqual(items.filter((x) => x.checkable).map((x) => [x.label, x.checked]), [["Part A · H&E", true], ["B1 · Ki-67 antibody", false], ["Show the slide tray", true]]);
  assert.deepEqual(items[4].action, { run: "slideOpen", seriesIndex: 2 });
  const last = CM.slideTrayItems(tray(1, false));
  assert.equal(last[0].disabled, false);
  assert.equal(last[1].disabled, true);
  assert.equal(last.at(-1).checked, false);
  // One slide, or none: no menu (and no "Slides" submenu in the pane menu).
  assert.deepEqual(CM.slideTrayItems({ slide: { tray: { shown: true, slides: [{ seriesIndex: 0, text: "x", current: true }] } } }), []);
  assert.deepEqual(CM.slideTrayItems({}), []);
});
