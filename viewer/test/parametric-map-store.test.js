// The parametric maps' store (src/viewer/parametric-map-store.js) over a source whose answers come when the test lets them: an object is replaced, or can't be read,
// while its values are on their way.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const K = require("./save-kit.js");
require("../src/viewer/colormaps.js");
require("../src/viewer/segmentation-store.js");
require("../src/viewer/value-blocks.js");
const { ParametricMapStore } = require("../src/viewer/parametric-map-store.js");

const STUDY = "1.2.3";
const SOP = "1.2.3.4";
let described;
test.before(async () => {
  const { wasm } = await K.load();
  described = wasm.readParametricMap(new Uint8Array(fs.readFileSync(path.join(__dirname, "../../test/files/pm/integer.dcm")))).describe();
  described.maps = described.maps.slice(0, 1).map((m) => ({ ...m, range: null }));
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

// `asked`: the calls that wait. answer(call, value) gives all frames of it that value.
function open() {
  const asked = [];
  const source = {
    can: () => true,
    wsRequest: (method, args) => (method === "studies.parametricMap" ? Promise.resolve(structuredClone(described)) : new Promise((resolve, reject) => asked.push({ args, resolve, reject }))),
  };
  const seriesList = [{ seriesInstanceUID: "1.2.3.5", seriesDescription: "ADC", instances: [{ sopInstanceUID: SOP, sopClassUID: "1.2.840.10008.5.1.4.1.1.30", kind: "map" }] }];
  const store = new ParametricMapStore({ source, studyStore: { getEntry: () => ({ studyInstanceUid: STUDY, seriesList }) } });
  const [record] = store.records(STUDY);
  const answer = ({ args, resolve }, value) => {
    const { rows: height, columns: width } = described;
    resolve({ frames: args.frames.map((index) => ({ index, width, height, values: Float32Array.from({ length: width * height }, (_, i) => value + i / (width * height)) })) });
  };
  return { store, record, asked, answer };
}

test("replaced while its values are on their way: the new object's range and values are read, and the old ones are nobody's", async () => {
  const { store, record, asked, answer } = open();
  await store.describe(record);
  assert.equal(store.styleOf(record), null);
  const plane = [...record.frames[0].keys()][0];
  assert.equal(store.valueAt(record, plane, [0, 0]), undefined);
  const old = asked.splice(0);
  assert.ok(old.length > 0);
  const readings = record.readings;

  store.replaced(new Set([SOP]));
  assert.equal(record.state, "listed");
  await store.describe(record);
  assert.notEqual(record.readings, readings, "a region's numbers are worked out anew");
  assert.equal(store.styleOf(record), null);
  assert.equal(store.valueAt(record, plane, [0, 0]), undefined);
  assert.ok(asked.length > 0, "asked for again, though the old answer hasn't come");
  for (const call of old) answer(call, 1000);
  await tick();
  assert.equal(store.styleOf(record), null);
  assert.equal(store.valueAt(record, plane, [0, 0]), undefined);
  for (const call of asked.splice(0)) answer(call, 5);
  await tick();
  const { low, high } = store.styleOf(record);
  assert.ok(low >= 5 && high <= 6, `${low} to ${high}`);
  assert.equal(store.valueAt(record, plane, [0, 0]), 5);
  assert.equal(store.asked.size, 0);
  store.close();
});

test("a map whose values could not be read is read again once its object was replaced", async () => {
  const { store, record, asked, answer } = open();
  await store.describe(record);
  store.styleOf(record);
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const call of asked.splice(0)) call.reject(new Error("gone"));
    await tick();
  } finally {
    console.warn = warn;
  }
  assert.equal(record.state, "failed");
  store.replaced(new Set([SOP]));
  await store.describe(record);
  assert.equal(store.styleOf(record), null);
  assert.ok(asked.length > 0);
  for (const call of asked.splice(0)) answer(call, 5);
  await tick();
  assert.ok(store.styleOf(record).low >= 5);
  store.close();
});

test("only a map that there is can be shown", async () => {
  const { store, record } = open();
  await store.describe(record);
  for (const at of ["0", 0.5, -1, 1, "length", null]) assert.equal(store.setMap(record.id, at), false, String(at));
  assert.equal(store.setMap(record.id, 0), true);
  assert.equal(record.at, 0);
  store.close();
});

test("replaced while its description is on its way: the old answer isn't taken", async () => {
  const { store, record } = open();
  const calls = [];
  const { source } = store;
  const real = source.wsRequest;
  source.wsRequest = (action, args) => (action === "studies.parametricMap" ? new Promise((resolve) => calls.push(resolve)) : real(action, args));
  const first = store.describe(record);
  store.replaced(new Set([SOP]));
  calls[0](await real("studies.parametricMap", {}));
  await first;
  assert.deepEqual([record.state, record.model], ["listed", null]);
  store.close();
});

test("who waits for a map is answered when the study is closed", async () => {
  const { store, record } = open();
  await store.describe(record);
  const waits = [store.styled(record), store.told()];
  await tick();
  store.close();
  const late = new Promise((resolve) => setTimeout(resolve, 200, "late"));
  assert.notEqual(await Promise.race([Promise.all(waits), late]), "late");
  assert.notEqual(await Promise.race([store.told(), late]), "late", "nor does one begin to wait then");
});

test("a map that fails after it was listed is told of as a change of the list", async () => {
  const { store, record, asked } = open();
  await store.describe(record);
  store.styleOf(record);
  const told = [];
  store.on(({ changes }) => told.push(...changes));
  const { warn } = console;
  console.warn = () => {};
  try {
    for (const call of asked.splice(0)) call.reject(new Error("gone"));
    await tick();
  } finally {
    console.warn = warn;
  }
  assert.deepEqual([store.list(STUDY), told.map((c) => c.parametricMap)], [[], [record.id]]);
  store.close();
});

test("the coarsest that a map may be asked for: one value for all of the largest that there is", async () => {
  const { WasmStudySource } = await import("../src/core/decode/wasm-source.js");
  const asked = (shrink) => WasmStudySource.prototype._parametricMapFrames.call({ _segmentationFile: () => 0, _job: async (entry, kind, given) => given.shrink }, null, { map: 0, frames: [0], shrink });
  assert.deepEqual([await asked(13), await asked(16), await asked(99), await asked(-1)], [13, 16, 16, 0]);
});
