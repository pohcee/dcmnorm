"use strict";
// What src/viewer/study-arrival.js says of an instance whose news isn't in the study's metadata yet (isBehind): from when
// the source tells of it until the metadata was read again, also when that fails.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const NOTHING = () => ({ layout: false, summary: false, replaced: new Set(), reread: new Set(), arrived: new Set(), failed: new Set(), corrected: new Set() });

function arrival() {
  const element = { on: () => element, off: () => element, text: () => element, prop: () => element };
  const warned = [];
  const DV = { studyViews: { tell: () => {} }, LoadStatus: class {} };
  const context = vm.createContext({ DV, console: { warn: (...said) => warned.push(said), error: (...said) => warned.push(said) } });
  DV.$ = () => element;
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/viewer/study-arrival.js"), "utf8"), context);
  let changed;
  const reloads = []; // { done, fail } of each that was asked for
  const entry = { studyInstanceUID: "1", seriesList: [], loadPromise: Promise.resolve() };
  const made = new DV.StudyArrival({
    source: { on: (name, fn) => (changed = fn), studyState: () => null },
    studyStore: {
      getEntry: () => entry,
      dropReplacedPictures: () => {},
      enqueueArrived: () => {},
      reloadStudyMetadata: () => new Promise((done, fail) => reloads.push({ done, fail })),
    },
    grid: {}, seriesPanel: {}, hanging: {}, studyUid: "1", onFirstSeries: () => {},
  });
  made.refresh = () => {};
  return { made, reloads, warned, tell: (more) => changed({ studyUid: "1", ...NOTHING(), ...more }) };
}
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

test("an instance is behind from the news of it until the metadata was read again", async () => {
  for (const name of ["corrected", "reread", "replaced", "arrived"]) {
    const { made, reloads, tell } = arrival();
    assert.equal(made.isBehind("1", "1.1"), false);
    tell({ layout: true, [name]: new Set(["1.1"]) });
    assert.equal(made.isBehind("1", "1.1"), true, `${name}: told`);
    await turn();
    assert.equal(reloads.length, 1);
    assert.equal(made.isBehind("1", "1.1"), true, `${name}: being read`);
    assert.equal(made.isBehind("1", "1.2"), false, "another one isn't");
    reloads[0].done();
    await turn();
    assert.equal(made.isBehind("1", "1.1"), false, `${name}: read`);
  }
});

test("it stays behind when the metadata could not be read, until it could", async () => {
  const { made, reloads, warned, tell } = arrival();
  tell({ layout: true, corrected: new Set(["1.1"]) });
  await turn();
  tell({ corrected: new Set(["1.2"]) }); // while it is read
  reloads[0].fail(new Error("lost"));
  await turn();
  assert.equal(warned.length, 1);
  for (const sop of ["1.1", "1.2"]) assert.equal(made.isBehind("1", sop), true, sop);
  // The next news, of something else, takes it along.
  tell({ arrived: new Set(["1.3"]) });
  await turn();
  assert.equal(reloads.length, 2, "read again, though that news alone needs none");
  for (const sop of ["1.1", "1.2", "1.3"]) assert.equal(made.isBehind("1", sop), true, sop);
  reloads[1].done();
  await turn();
  for (const sop of ["1.1", "1.2", "1.3"]) assert.equal(made.isBehind("1", sop), false, sop);
});

// A pane's line (paneText): of its series only, while images of it are still to come; never of its study, nor for an empty
// pane or one kept for a prior.
function panes(states, { offline = false } = {}) {
  const DV = { studyViews: { tell: () => {} }, LoadStatus: class { get isOffline() { return offline; } } };
  const element = { on: () => element, off: () => element, text: () => element, prop: () => element };
  const context = vm.createContext({ DV, console });
  DV.$ = () => element;
  DV.getSeriesImageInstances = (series) => series.images;
  DV.getFrameCountForInstance = () => 1;
  DV.seriesLoad = (state) => ({ here: state.complete, total: state.total });
  DV.failureReason = () => "it failed";
  DV.failureLines = () => "";
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/viewer/study-arrival.js"), "utf8"), context);
  const study = { listing: "complete", total: 10, complete: 4, arriving: 6, failed: 0, failures: [], done: false, series: new Map(Object.entries(states)) };
  const made = new DV.StudyArrival({
    source: { on: () => {}, studyState: () => study },
    studyStore: { getEntry: () => null },
    grid: {}, seriesPanel: {}, hanging: {}, studyUid: "1", onFirstSeries: () => {},
  });
  const pane = (series, more = {}) => ({ studyEntry: series ? { studyInstanceUID: "1" } : null, selectedSeries: series ? { seriesInstanceUID: series, images: [{}, {}] } : null, ...more });
  return { made, pane };
}

test("a pane's line is of its series while images of it are still to come; nothing of its study, nothing in an empty pane", () => {
  const series = (complete, total, more = {}) => ({ complete, total, arriving: total - complete, renewing: 0, failed: 0, failures: [], ...more });
  const { made, pane } = panes({ a: series(1, 4), b: series(4, 4), c: series(2, 4, { failed: 2, arriving: 0, failures: [{ sop: "x" }, { sop: "y" }] }) });
  const a = made.paneText(pane("a"));
  assert.equal(a.coming, true);
  assert.equal(a.text, "Series incomplete: 1 of 4 images");
  assert.equal(made.paneText(pane("b")), null, "its series is here: the study that isn't is the status row's");
  assert.equal(made.paneText(pane("c")).coming, false, "only failed: the failure says it, not a line");
  assert.equal(made.paneText(pane(null)), null, "an empty pane");
  assert.equal(made.paneText(pane(null, { isReserved: true })), null, "a pane kept for a prior");
  const offline = panes({ a: series(1, 4) }, { offline: true });
  assert.equal(offline.made.paneText(offline.pane("a")).coming, false, "offline: nothing is on its way");
});
