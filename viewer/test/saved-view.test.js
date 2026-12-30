"use strict";
// How a pane showed what it showed, as JSON (src/extensions/saved-view.js): what can be used of one, whatever it is, and
// which parts can't. That the viewer shows it again is test/ui/extensions-state.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../src/extensions/saved-view.js");
const FLAT = {
  window: { center: 40, width: 400 }, zoom: 2.5, pan: [10, -4], rotation: 90, flipH: true, flipV: false, invert: true,
  presentationState: null, mpr: null,
};
const PLANE = {
  plane: "oblique", slabMm: 12, projection: "average", basis: [[0.8, 0.6, 0], [0, 0, -1]], origin: [1, 2, 3], seriesUid: "1.2.3",
};
const VOLUME = {
  plane: "3d", slabMm: 0, projection: "mip", basis: [[1, 0, 0], [0, 0, -1]], origin: [1, 2, 3],
  vr: { preset: "ct-bone", shading: false, spacingMm: 0.7, crop: [0, 0, 0.25, 1, 1, 1], clip: null },
};
const at = { study: "1.2", series: "1.2.3", sop: "1.2.3.4", frame: 2 };
const through = (value) => JSON.parse(JSON.stringify(value));
const parts = (lacks) => [...lacks].sort();

test("the volumes of a series: an image of many frames is one each, the single frames of each of its parts one together", async () => {
  const { volumesOf } = await load();
  const inst = (sop, frames) => ({ sopInstanceUID: sop, numberOfFrames: frames });
  const entry = { seriesList: [
    { seriesInstanceUID: "1.1", instances: [inst("a", 1), inst("b", 1), inst("c", 1)] },
    { seriesInstanceUID: "1.2", instances: [inst("d", 40), inst("e", 40)] },
    { seriesInstanceUID: "1.2", instances: [inst("f", 40)] },
    { seriesInstanceUID: "1.3", instances: [inst("g", 30)] },
    { seriesInstanceUID: "1.5", instances: [inst("h", 1), inst("i", 1)] },
    { seriesInstanceUID: "1.5", instances: [inst("j", 1), inst("k", 1)] },
  ] };
  assert.deepEqual(["1.1", "1.2", "1.3", "1.4", "1.5"].map((uid) => volumesOf(entry, uid)), [1, 3, 1, 0, 2], "a series split in two parts of single frames: two");
});

test("what was saved is read back whole, through JSON", async () => {
  const { saveView, readView } = await load();
  for (const view of [FLAT, { ...FLAT, mpr: PLANE }, { ...FLAT, mpr: VOLUME }]) {
    const read = readView(through(saveView({ ...at, view: { ...view, layout: { grid: "2x2" } } })));
    assert.deepEqual(parts(read.lacks), []);
    assert.deepEqual(read.place, at);
    assert.deepEqual(read.view, view);
  }
});

// A host may read version 1 (types/contract.d.ts SavedView). A member may be added here; one that goes or gets another
// meaning is version 2.
test("version 1 has these members, made of what a pane says", async () => {
  const { saveView, VERSION } = await load();
  const { serializeView } = require("../src/viewer/view-state.js");
  assert.equal(VERSION, 1);
  const imageState = { zoom: 2, panX: 30, panY: -10, rotation: 90, flipH: true, flipV: false, invert: true };
  const shown = (more) => serializeView({ imageState, fitScale: 0.5, window: { center: 40, width: 400 }, presentationState: null, layout: "2x2", ...more });
  const image = { window: { center: 40, width: 400 }, zoom: 2, pan: [60, -20], rotation: 90, flipH: true, flipV: false, invert: true, presentationState: null, mpr: null };
  const whole = { version: 1, ...at, view: image, slide: null, tiles: null, fusion: null, frameOfReference: "1.9" };
  const saved = (more) => through(saveView({ ...at, view: shown(), fusion: null, frameOfReference: "1.9", ...more }));
  assert.deepEqual(saved(), whole);
  assert.deepEqual(saved({ view: shown({ window: null, presentationState: "1.5" }) }).view, { ...image, window: null, presentationState: "1.5" });

  const place = { rowDir: [0, 1, 0], colDir: [0, 0, -1], origin: [7, 8, 9], slabMm: 4, projection: "minip", seriesUid: "1.2.3" };
  const basis = [[0, 1, 0], [0, 0, -1], [-1, 0, 0]];
  const mprOf = (mpr) => saved({ view: shown({ mpr }) }).view.mpr;
  const plane = { plane: "sagittal", basis, origin: [7, 8, 9], slabMm: 4, projection: "minip", seriesUid: "1.2.3" };
  assert.deepEqual(mprOf({ ...place, plane: "sagittal" }), plane);
  const vr = { preset: "ct-bone", shading: true, spacingMm: 0.7, crop: null, clip: null };
  const camera = { ...plane, plane: "3d", vr: { preset: "ct-bone", shading: true, spacingMm: 0.7 } };
  assert.deepEqual(mprOf({ ...place, plane: "3d", vr }), camera);
  const cut = { ...vr, crop: { min: [0, 0, 0.25], max: [1, 1, 1] }, clip: { flip: false } };
  assert.deepEqual(mprOf({ ...place, plane: "3d", vr: cut }).vr, { ...camera.vr, crop: [0, 0, 0.25, 1, 1, 1], clip: { flip: false } });

  const slide = { centerX: 1, centerY: 2, scale: 0.5, level: "auto", focalPlane: 0, opticalPath: 0, rotation: 0, flipH: false, flipV: false };
  assert.deepEqual(saved({ slide }), { ...whole, view: null, slide });
  const { fusion: none, ...unsaid } = whole;
  assert.deepEqual(saved({ fusion: undefined }), unsaid, "colours that aren't known are no colours that are known to be none");
});

test("the colours: whole, none, not said, or damaged", async () => {
  const { saveView, readView } = await load();
  const overlay = { study: "1.2", series: "1.2.4", sop: "1.2.4.1", colormap: "hot", opacity: 0.4, window: { low: 0, width: 5 }, hidden: false };
  const saved = (fusion) => through(saveView({ ...at, view: FLAT, fusion }));
  for (const fusion of [null, { base: "hot", overlay: null }, { base: null, overlay }, { base: null, overlay: { ...overlay, sop: null, window: null } }]) {
    const read = readView(saved(fusion));
    assert.deepEqual([read.fusion, parts(read.lacks)], [fusion, []]);
  }
  const { fusion: none, ...older } = saved(null);
  assert.deepEqual([readView(older).fusion, parts(readView(older).lacks)], [undefined, []], "an older one doesn't say");
  for (const change of [{ study: "x" }, { series: null }, { sop: 5 }, { colormap: 5 }, { opacity: 2 }, { window: { low: 0, width: 0 } }, { hidden: 1 }]) {
    const read = readView(saved({ base: null, overlay: { ...overlay, ...change } }));
    assert.deepEqual([read.fusion, parts(read.lacks), read.view], [null, ["fusion"], FLAT], JSON.stringify(change));
  }
  for (const fusion of [5, {}, { base: 5, overlay: null }, { base: null }]) assert.deepEqual(parts(readView(saved(fusion)).lacks), ["fusion"]);
});

test("a slide has its own view, and a grid of tiles is said to be missing", async () => {
  const { saveView, readView } = await load();
  const slide = { centerX: 1, centerY: 2, scale: 0.5, focalPlane: 0, opticalPath: 0, rotation: 0, level: "auto", flipH: false, flipV: false };
  const read = readView(through(saveView({ ...at, view: FLAT, slide })));
  assert.deepEqual([read.view, read.slide, parts(read.lacks)], [null, slide, []]);
  assert.deepEqual(parts(readView(saveView({ ...at, view: FLAT, tiles: "2x2" })).lacks), ["tiles"]);
  assert.deepEqual(parts(readView(saveView({ ...at, slide: { ...slide, scale: -1 } })).lacks), ["slide"]);
});

test("a slide's parts that the pane doesn't show are named: another level, focal plane or optical path is another picture", async () => {
  const { lackingSlide, inOrder } = await load();
  const slide = { centerX: 100, centerY: 200, scale: 0.5, focalPlane: 1, opticalPath: 1, rotation: 350, level: 2, flipH: false, flipV: false };
  const named = (change, wanted = slide) => inOrder(lackingSlide(wanted, { ...slide, ...change }));
  assert.deepEqual(named({}), []);
  assert.deepEqual(named({ rotation: -10 }), [], "the same turn");
  for (const change of [{ level: "auto" }, { focalPlane: 0 }, { opticalPath: 0 }]) assert.deepEqual(named(change), ["slide"], JSON.stringify(change));
  assert.deepEqual(named({ scale: 0.6 }), ["zoom"]);
  assert.deepEqual(named({ centerY: 300 }), ["pan"]);
  assert.deepEqual([named({ rotation: 80 }), named({ flipV: true })], [["rotation"], ["rotation"]]);
  assert.deepEqual(inOrder(lackingSlide(slide, null)), ["slide"]);
});

test("a plane or a camera is kept with its frame of reference; in one that can't be told it has no place", async () => {
  const { saveView, readView } = await load();
  for (const [mpr, part] of [[PLANE, "plane"], [VOLUME, "camera"]]) {
    const saved = saveView({ ...at, view: { ...FLAT, mpr }, frameOfReference: "1.9" });
    assert.equal(readView(through(saved)).frameOfReference, "1.9");
    assert.equal(readView({ ...saved, frameOfReference: null }).frameOfReference, null);
    for (const frameOfReference of ["x", 5, undefined]) {
      const read = readView({ ...saved, frameOfReference });
      assert.deepEqual([parts(read.lacks), read.view.mpr.basis, read.view.mpr.origin], [[part], undefined, undefined]);
    }
  }
  assert.deepEqual(parts(readView({ ...saveView({ ...at, view: FLAT }), frameOfReference: 5 }).lacks), [], "an image's isn't used");
});

test("whether a plane or a camera has anything of the volume before it", async () => {
  const { missesVolume } = await load();
  const box = { center: [0, 0, 0], halves: [[50, 0, 0], [0, 50, 0], [0, 0, 20]] };
  const field = [100, 100];
  const axial = (origin) => missesVolume({ plane: "axial", basis: [[1, 0, 0], [0, 1, 0]], origin }, box, field);
  assert.deepEqual([axial([0, 0, 0]), axial([0, 0, 20]), axial([0, 0, 21])], [false, false, true]);
  assert.deepEqual([axial([99, 0, 0]), axial([101, 0, 0]), axial([0, -101, 0])], [false, true, true]);
  const s = Math.SQRT1_2;
  const tilted = (z) => missesVolume({ plane: "oblique", basis: [[2, 0, 0], [0, s, s]], origin: [0, 0, z] }, box, field);
  assert.deepEqual([tilted(60), tilted(75)], [false, true], "a turned one reaches farther");
  const camera = (origin) => missesVolume({ plane: "3d", basis: [[1, 0, 0], [0, 1, 0]], origin }, box, field);
  assert.deepEqual([camera([0, 0, 500]), camera([500, 0, 0])], [false, true]);
});

test("another version gives its place only", async () => {
  const { readView } = await load();
  for (const version of [0, 2, "1", undefined]) {
    const read = readView({ version, ...at, view: FLAT });
    assert.deepEqual([read.place, read.view, parts(read.lacks)], [at, null, ["version"]]);
  }
});

test("each damaged part is left out by its name, the others stay", async () => {
  const { saveView, readView } = await load();
  const read = (change, view = FLAT) => readView(saveView({ ...at, view: { ...view, ...change } }));
  const cases = [
    ["window", { window: { center: 1, width: 0 } }, "window", null],
    ["window", { window: "wide" }, "window", null],
    ["zoom", { zoom: -1 }, "zoom", 1],
    ["zoom", { zoom: Infinity }, "zoom", 1],
    ["window", { window: { center: 1e300, width: 1 } }, "window", null],
    ["window", { window: { center: 0, width: 1e300 } }, "window", null],
    ["window", { window: { center: 0, width: 1e-300 } }, "window", null],
    ["pan", { pan: [1] }, "pan", [0, 0]],
    ["pan", { pan: [0, 1e9] }, "pan", [0, 0]],
    ["rotation", { rotation: 45 }, "rotation", 0],
    ["rotation", { flipH: "yes" }, "flipH", false],
    ["invert", { invert: 1 }, "invert", false],
    ["presentation", { presentationState: {} }, "presentationState", null],
  ];
  for (const [part, change, name, left] of cases) {
    const { view, lacks } = read(change);
    assert.deepEqual(parts(lacks), [part]);
    assert.deepEqual(view[name], left);
    assert.deepEqual(view.window, part === "window" ? null : FLAT.window);
  }
  const planes = [
    ["plane", { plane: "curved" }],
    ["plane", { basis: [[1, 0, 0], [1, 0, 0]] }],
    ["plane", { basis: [[0, 0, 0], [0, 1, 0]] }],
    ["plane", { origin: [1, 2, null] }],
    ["plane", { origin: [1, 2, 1e9] }],
    ["slab", { slabMm: 1e6 }],
    ["slab", { projection: "sum" }],
  ];
  for (const [part, change] of planes) assert.deepEqual(parts(read({ mpr: { ...PLANE, ...change } }).lacks), [part], JSON.stringify(change));
  const volumes = [
    ["preset", { preset: 3 }],
    ["zoom", { spacingMm: 0 }],
    ["crop", { crop: [0, 0, 1, 1, 1, 0] }],
    ["crop", { crop: "all" }],
  ];
  for (const [part, change] of volumes) {
    const { lacks } = read({ mpr: { ...VOLUME, vr: { ...VOLUME.vr, ...change } } });
    assert.deepEqual(parts(lacks), [part], JSON.stringify(change));
  }
  assert.deepEqual(parts(read({ mpr: { ...VOLUME, basis: null } }).lacks), ["camera"]);
});

test("anything at all is read without a throw, and names no place that it doesn't have", async () => {
  const { readView, VERSION } = await load();
  const none = { study: null, series: null, sop: null, frame: null };
  for (const given of [null, undefined, 5, "x", [], {}, () => {}]) assert.deepEqual(readView(given).place, none);
  const values = [null, undefined, 5, NaN, "x", [], {}, [[]], true, { window: {} }, { mpr: { vr: 3 } }, { mpr: { plane: "3d" } }, { mpr: [] }];
  for (const view of values) for (const slide of values) {
    assert.doesNotThrow(() => readView({ version: VERSION, study: view, series: slide, sop: view, frame: slide, view, slide, tiles: view }));
  }
  const read = readView({ version: VERSION, study: "../1", series: "1.2;", sop: "1".repeat(65), frame: 0, view: FLAT, slide: null, tiles: null });
  assert.deepEqual([read.place, parts(read.lacks)], [none, ["image"]]);
});

test("what the pane doesn't show of it is named, by what the pane says", async () => {
  const { lacking, inOrder, PARTS } = await load();
  const named = (wanted, now) => inOrder(lacking(wanted, now));
  assert.deepEqual(named(FLAT, through(FLAT)), []);
  assert.deepEqual(named(FLAT, { ...FLAT, window: { center: 40.2, width: 400.3 } }), [], "a window is in whole steps");
  assert.deepEqual(named(FLAT, { ...FLAT, window: null, zoom: 1, rotation: 0 }), ["window", "zoom", "rotation"]);
  const flat = (mpr) => ({ ...FLAT, mpr });
  assert.deepEqual(named(flat(PLANE), flat(through(PLANE))), []);
  assert.deepEqual(named(flat(PLANE), flat({ ...PLANE, origin: [1, 2, 8] })), ["plane"]);
  assert.deepEqual(named(flat(PLANE), flat({ ...PLANE, projection: "mip", slabMm: 3 })), ["slab"]);
  assert.deepEqual(named(flat(PLANE), FLAT), ["plane", "slab"]);
  assert.deepEqual(named(flat(VOLUME), flat(through(VOLUME))), []);
  assert.deepEqual(named(flat(VOLUME), FLAT), ["zoom", "camera", "preset", "crop"]);
  const other = { ...VOLUME, basis: [[0, 1, 0], [0, 0, -1]], vr: { ...VOLUME.vr, preset: "x", crop: undefined } };
  assert.deepEqual(named(flat(VOLUME), flat(other)), ["camera", "preset", "crop"]);
  assert.deepEqual(named(FLAT, null), ["window", "zoom", "pan", "rotation", "invert"]);
  assert.deepEqual(inOrder(new Set([...PARTS].reverse())), [...PARTS]);
});

test("the segmentations that were shown", async () => {
  const { saveView, readView } = await load();
  const saved = (more) => through(saveView({ ...at, view: FLAT, ...more }));
  assert.equal("segmentations" in saved({}), false, "a study without any says nothing");
  for (const segmentations of [[], ["1.2.3", "1.2.4"]]) {
    const read = readView(saved({ segmentations, hasSegmentations: true }));
    assert.deepEqual([read.segmentations, parts(read.lacks)], [segmentations, []]);
  }
  assert.deepEqual([readView(saved({})).segmentations, parts(readView(saved({})).lacks)], [null, []]);
  for (const segmentations of ["1.2.3", [5], ["x"], null]) {
    const read = readView({ ...saved({}), segmentations });
    assert.deepEqual([read.segmentations, parts(read.lacks), read.view], [null, ["segmentations"], FLAT], JSON.stringify(segmentations));
  }
});
