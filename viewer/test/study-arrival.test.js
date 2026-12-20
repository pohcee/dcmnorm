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
