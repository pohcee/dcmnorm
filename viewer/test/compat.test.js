"use strict";
// Objects an earlier viewer of this lineage wrote still read (creator "SAFEBRIDGE"), next to the DCMNORM VIEWER ones. // compat: SafeBridge
// That product put its creator at (0099,0020), so its records sit at (0099,2010) and (0099,2011): block 0x20.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { findPrivateBlock, privateElementTag, CREATORS } = require("../app/js/viewer/private-tags.js");
const { recordsFromMetadata } = require("../app/js/viewer/measurement-save.js");
const { supersededSopUids } = require("../app/js/viewer/study-store.js");

let wasm;
test.before(async () => {
  const F = await import("./fixtures.mjs");
  wasm = await F.loadWasm();
});

const SERIES = "1.2.3.4";
const stored = (by, saveId, id) => JSON.stringify({
  v: 1, by, series: SERIES, saveId, savedAt: "2026-12-01T10:00:00Z",
  measurements: [{ id, type: "length", points: [[1, 2], [3, 4]], sop: "1.2.3.4.5", series: SERIES, seriesNumber: 1 }],
});

// A GSPS as writeJson writes it and readJson reads it back (the flat form the viewer's metadata has).
function gsps({ sop, label, creator, creatorKey, block, body, marker }) {
  const tag = (el) => (block * 256 + el).toString(16).padStart(4, "0");
  const j = { SOPClassUID: "1.2.840.10008.5.1.4.1.1.11.1", SOPInstanceUID: sop, ContentLabel: label };
  j["0099" + creatorKey] = { vr: "LO", Value: creator };
  j["0099" + tag(0x10)] = { vr: "UT", Value: body };
  if (marker) j["0099" + tag(0x11)] = { vr: "UT", Value: marker };
  return JSON.parse(wasm.readJson(wasm.writeJson(JSON.stringify(j), {})));
}
const study = (...instances) => ({ series: [{ instances }] });

test("findPrivateBlock finds the creator's block, or null", () => {
  assert.deepEqual(CREATORS, ["DCMNORM VIEWER", "SAFEBRIDGE"]); // compat: SafeBridge
  const ds = { "00990010": { vr: "LO", Value: "OTHER" }, "00990020": { vr: "LO", Value: "DCMNORM VIEWER " } };
  assert.equal(findPrivateBlock(ds, 0x0099, CREATORS), 0x20);
  assert.equal(findPrivateBlock({ "00990011": ["DCMNORM VIEWER"] }, 0x0099, CREATORS), 0x11);
  assert.equal(findPrivateBlock({ "00990010": "OTHER" }, 0x0099, CREATORS), null);
  assert.equal(findPrivateBlock({}, 0x0099, CREATORS), null);
  assert.equal(findPrivateBlock(null, 0x0099, CREATORS), null);
  assert.equal(privateElementTag(0x0099, 0x20, 0x10), "00992010");
  assert.equal(privateElementTag(0x0099, 0x10, 0x11), "00991011");
});

test("SafeBridge GSPS still recognised (creator at (0099,0020), records at (0099,2010))", () => { // compat: SafeBridge
  const inst = gsps({ sop: "9.1", label: "SB_MEASURE", creator: "SAFEBRIDGE", creatorKey: "0020", block: 0x20, body: stored("x", "s1", "m1") }); // compat: SafeBridge
  assert.equal(inst["00990020"].Value, "SAFEBRIDGE"); // compat: SafeBridge
  const records = recordsFromMetadata(study(inst), "9.9");
  assert.deepEqual(records.map((r) => [r.id, r.owner]), [["m1", "x"]]);
});

test("a creator in another slot reads too: (0099,0010) SAFEBRIDGE, records at (0099,1010)", () => { // compat: SafeBridge
  const inst = gsps({ sop: "9.2", label: "SB_MEASURE", creator: "SAFEBRIDGE", creatorKey: "0010", block: 0x10, body: stored("y", "s1", "m2") }); // compat: SafeBridge
  assert.deepEqual(recordsFromMetadata(study(inst), "9.9").map((r) => r.id), ["m2"]);
});

test("DCMNORM VIEWER GSPS at block 0x20 is recognised", () => {
  const inst = gsps({ sop: "9.3", label: "DV_MEASURE", creator: "DCMNORM VIEWER", creatorKey: "0020", block: 0x20, body: stored("z", "s1", "m3") });
  assert.equal(inst["00990020"].Value, "DCMNORM VIEWER");
  assert.deepEqual(recordsFromMetadata(study(inst), "9.9").map((r) => [r.id, r.owner]), [["m3", "z"]]);
});

test("a GSPS of another creator is ignored", () => {
  const inst = gsps({ sop: "9.4", label: "DV_MEASURE", creator: "DCMNORM VIEWER", creatorKey: "0020", block: 0x20, body: stored("z", "s1", "m4") });
  inst["00990020"] = { vr: "LO", Value: "SOMEONE ELSE" };
  assert.deepEqual(recordsFromMetadata(study(inst), "9.9"), []);
});

test("a workspace marker at (0099,2011) of either creator supersedes", () => {
  const old = gsps({ sop: "9.5", label: "DV_MEASURE", creator: "DCMNORM VIEWER", creatorKey: "0020", block: 0x20, body: stored("u", "s1", "old") });
  const marker = JSON.stringify({ v: 1, user: "u", set: "gsps:" + SERIES, supersedes: ["9.5"] });
  const neu = gsps({ sop: "9.6", label: "SB_MEASURE", creator: "SAFEBRIDGE", creatorKey: "0020", block: 0x20, body: stored("u", "s2", "new"), marker }); // compat: SafeBridge
  assert.deepEqual([...supersededSopUids(study(old, neu))], ["9.5"]);
  assert.deepEqual(recordsFromMetadata(study(old, neu), "9.9").map((r) => r.id), ["new"]);
});
