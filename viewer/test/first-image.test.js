"use strict";
// A series that is opened while its images are still being listed goes to its first image once that is known
// (ViewportController.settleOnFirstImage), unless the reader has done something in the pane.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const context = vm.createContext({
  DVPrivateTags: require("../src/viewer/private-tags.js"), DVSeriesParts: require("../src/core/viewer-core/series-parts.js"), DVViewState: require("../src/viewer/view-state.js"),
  console, setTimeout, clearTimeout, performance, Date, DV: { $: () => ({}) },
});
context.window = context;
for (const file of ["../src/viewer/study-store.js", "../src/viewer/viewport-controller.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
const VC = context.DV.ViewportController;

const image = (n) => ({ kind: "image", sopInstanceUID: `i${n}`, seriesInstanceUID: "s", InstanceNumber: n });
const seriesOf = (...numbers) => ({ seriesInstanceUID: "s", modality: "MR", instances: numbers.map(image) });
const press = (type) => new Event(type);

async function opened(...numbers) {
  const root = new EventTarget();
  const drawn = [];
  const toCome = new Set(); // SOPs that are listed and not here yet
  const pane = Object.create(VC.prototype);
  Object.assign(pane, {
    $root: [root], source: { studyState: () => null }, studyEntry: { seriesList: [seriesOf(...numbers)] }, mprController: { active: false },
    studyStore: { imageArrived: (one) => !toCome.has(one.sopInstanceUID) },
    _paneWindowGone: () => false, _clearLoadFailure() {}, applyDefaultFrameRateForSelection() {}, _setDisplayRuleNow() {}, clearViewport() {}, setViewerToolMode() {}, onSelectionChanged() {}, paintToolbar() {},
    isImageSelectionActive: () => true, renderCurrentSeriesImage: async () => { drawn.push(pane.shownSopInstanceUID); },
  });
  Object.defineProperty(pane, "shownSopInstanceUID", { get: () => pane.selectedSeries.instances[pane.selectedSeriesImageIndex].sopInstanceUID });
  await pane._selectSeriesIndex(0);
  return {
    pane, drawn, root, toCome,
    // More of the series is listed: the image that is shown stays (followShownImage).
    list(...now) {
      const sop = pane.shownSopInstanceUID;
      pane.selectedSeries = pane.studyEntry.seriesList[0] = seriesOf(...now);
      pane.selectedSeriesImageIndex = now.findIndex((n) => `i${n}` === sop);
    },
  };
}

test("goes to image 1 as soon as it is listed, once", async () => {
  const { pane, drawn, list } = await opened(7);
  list(3, 7);
  pane.settleOnFirstImage(false);
  assert.deepEqual(drawn, ["i7"], "3 need not be the first");
  list(1, 3, 7);
  pane.settleOnFirstImage(false);
  assert.deepEqual(drawn, ["i7", "i1"]);
  list(0, 1, 3, 7);
  pane.settleOnFirstImage(true);
  assert.deepEqual(drawn, ["i7", "i1"]);
});

test("the picture that is shown stays until the first image is here, which is asked for meanwhile", async () => {
  const { pane, drawn, list, toCome } = await opened(7);
  toCome.add("i1");
  list(1, 3, 7);
  pane.settleOnFirstImage(false);
  assert.deepEqual(drawn, ["i7"]);
  assert.equal(pane.awaitedImage, "i1");
  toCome.clear();
  pane.settleOnFirstImage(false);
  assert.deepEqual(drawn, ["i7", "i1"]);
  assert.equal(pane.awaitedImage, "");
});

test("a pane that has no picture yet goes to the first image at once", async () => {
  const { pane, drawn, list, toCome } = await opened(7);
  toCome.add("i1").add("i7");
  list(1, 3, 7);
  pane.settleOnFirstImage(false);
  assert.deepEqual(drawn, ["i7", "i1"]);
});

test("not to an image that failed before its number was known", async () => {
  const { pane, drawn, list } = await opened(7);
  list(0, 1, 7);
  pane.selectedSeries.instances[0].InstanceNumber = null;
  pane.source.instanceState = (study, sop) => ({ state: sop === "i0" ? "failed" : "here" });
  pane.settleOnFirstImage(true);
  assert.deepEqual(drawn, ["i7", "i1"]);
});

test("a series whose numbers begin later: once all of it is listed", async () => {
  const { pane, drawn, list } = await opened(17);
  list(11, 12, 17);
  pane.settleOnFirstImage(false);
  pane.settleOnFirstImage(true);
  assert.deepEqual(drawn, ["i17", "i11"]);
});

test("stays where the reader has done something, went on, or has looked at it for long", async () => {
  const cases = {
    "a click": ({ root }) => root.dispatchEvent(press("pointerdown")),
    "the wheel": ({ root }) => root.dispatchEvent(press("wheel")),
    "another image": ({ pane }) => { pane.selectedSeriesImageIndex = 1; },
    "MPR": ({ pane }) => { pane.mprController.active = true; },
    "a long look": ({ pane }) => { pane._opening.until = Date.now() - 1; },
  };
  for (const [name, act] of Object.entries(cases)) {
    const v = await opened(7);
    v.list(1, 5, 7);
    act(v);
    v.pane.settleOnFirstImage(true);
    assert.deepEqual(v.drawn, ["i7"], name);
  }
});

test("a series that has been made of sets since goes to its first set; a pane that was opened with another set stays there", async () => {
  for (const [wasSet, expected] of [[false, 0], [true, 1]]) {
    const { pane } = await opened(7);
    const sets = [1, 2].map((index) => ({ ...seriesOf(index === 1 ? 1 : 7), virtual: { set: { index, count: 2 } } }));
    if (wasSet) {
      pane.studyEntry.seriesList = sets;
      await pane._selectSeriesIndex(1);
    }
    pane.studyEntry.seriesList = sets;
    pane.selectedSeries = sets[1];
    pane.selectedSeriesImageIndex = 0;
    pane.settleOnFirstImage(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(sets.indexOf(pane.selectedSeries), expected);
  }
});

test("a pane that was given an image stays there, whatever is listed before it", async () => {
  const { pane, drawn, list } = await opened(7);
  pane.holdImage();
  list(1, 3, 7);
  pane.settleOnFirstImage(false);
  pane.settleOnFirstImage(true);
  assert.deepEqual(drawn, ["i7"]);
});
