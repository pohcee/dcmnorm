"use strict";
// What src/viewer/study-arrival.js says of an instance whose news isn't in the study's metadata yet (isBehind): from when
// the source tells of it until the metadata was read again, also when that fails.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const NOTHING = () => ({ layout: false, summary: false, replaced: new Set(), reread: new Set(), arrived: new Set(), failed: new Set(), corrected: new Set() });

function arrival({ controllers = [] } = {}) {
  const element = { on: () => element, off: () => element, text: () => element, prop: () => element };
  const warned = [];
  const DV = { studyViews: { tell: () => {} }, LoadStatus: class {}, eachPane: () => {} };
  const clock = { now: 0 };
  const timers = []; // { at, fn } of each longer wait
  const setTimer = (fn, ms) => (ms > 0 ? timers.push({ at: clock.now + ms, fn }) : setTimeout(fn, 0));
  const clearTimer = (id) => id && timers[id - 1] && (timers[id - 1].fn = () => {});
  const pass = (ms) => {
    clock.now += ms;
    for (const timer of timers) if (timer.at <= clock.now) { const { fn } = timer; timer.fn = () => {}; fn(); }
  };
  const context = vm.createContext({ DV, performance: { now: () => clock.now }, setTimeout: setTimer, clearTimeout: clearTimer, console: { warn: (...said) => warned.push(said), error: (...said) => warned.push(said) } });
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
    grid: { controllers }, seriesPanel: {}, hanging: {}, studyUid: "1", onFirstSeries: () => {},
  });
  made.refresh = () => {};
  return { made, DV, reloads, warned, pass, tell: (more) => changed({ studyUid: "1", ...NOTHING(), ...more }) };
}
// Long enough for the steps of a run, which are tasks of their own.
const turn = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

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

test("what the page draws in its turn after the metadata was read is no longer behind", async () => {
  const { made, reloads, tell } = arrival();
  tell({ layout: true, corrected: new Set(["1.1"]) });
  await turn();
  reloads[0].done();
  for (let i = 0; i < 5; i += 1) await Promise.resolve(); // before the next task
  assert.equal(made.isBehind("1", "1.1"), false);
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

// One run that took 30 ms, and then news of `more`.
async function afterARun(more, options) {
  const all = arrival(options);
  all.tell({ layout: true, arrived: new Set(["1.1"]) });
  await turn();
  all.pass(30);
  all.reloads[0].done();
  await turn();
  all.tell({ layout: true, ...more });
  await turn();
  return all;
}

test("what only adds to a study waits while every pane has its picture, in proportion to how long a run takes", async () => {
  const { reloads, pass, tell, made } = await afterARun({ arrived: new Set(["1.2"]) });
  assert.equal(reloads.length, 1, "the page has a rest");
  tell({ layout: true, arrived: new Set(["1.3"]) });
  pass(500);
  await turn();
  assert.equal(reloads.length, 1);
  assert.equal(made.isBehind("1", "1.2"), true);
  pass(200);
  await turn();
  assert.equal(reloads.length, 2, "both at once");
  reloads[1].done();
  await turn();
  for (const sop of ["1.2", "1.3"]) assert.equal(made.isBehind("1", sop), false, sop);
});

test("what is wrong or failed is not put off, nor what a pane waits for", async () => {
  for (const name of ["replaced", "reread", "failed", "corrected"]) assert.equal((await afterARun({ [name]: new Set(["1.1"]) })).reloads.length, 2, name);
  for (const waits of [{ waitsForImage: true }, { awaitedImage: "1.2" }, { isReserved: true }]) {
    assert.equal((await afterARun({ arrived: new Set(["1.2"]) }, { controllers: [waits] })).reloads.length, 2, Object.keys(waits)[0]);
  }
});

test("what is put off is applied at once when a pane begins to wait, or someone asks for the latest of the study", async () => {
  const pane = { waitsForImage: false };
  const scrolled = await afterARun({ arrived: new Set(["1.2"]) }, { controllers: [pane] });
  assert.equal(scrolled.reloads.length, 1);
  pane.waitsForImage = true;
  scrolled.made.viewChanged();
  await turn();
  assert.equal(scrolled.reloads.length, 2);

  const asked = await afterARun({ arrived: new Set(["1.2"]) });
  const reading = asked.DV.studyViews.rereading("1", new Set(["1.1"]), {});
  assert.equal(reading.isKnown, true);
  await turn();
  assert.equal(asked.reloads.length, 2);
  asked.reloads[1].done();
  await reading.done;
  assert.equal(asked.DV.studyViews.rereading("1", new Set(["1.1"]), {}), null, "nothing waits any more");
});

test("a viewer that is closed applies nothing more", async () => {
  const { made, reloads, pass } = await afterARun({ arrived: new Set(["1.2"]) });
  made.closed = true;
  pass(5000);
  await turn();
  assert.equal(reloads.length, 1);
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
