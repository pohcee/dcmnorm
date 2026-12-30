// The sidebar tabs' pure part (src/viewer/findings-panel.js): which tabs exist. "report" only once the report tab enabled it.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

test("normalizeTab: report is series until enableTab(\"report\"), then report", () => {
  delete require.cache[require.resolve("../src/viewer/findings-panel.js")];
  const P = require("../src/viewer/findings-panel.js");
  assert.equal(P.normalizeTab("report"), "series");
  assert.equal(P.normalizeTab("findings"), "series", "the list above the series, not a tab");
  assert.deepEqual(P.tabs(), ["series"]);
  P.enableTab("report");
  assert.equal(P.normalizeTab("report"), "report");
  assert.deepEqual(P.tabs(), ["series", "report"]);
  P.enableTab("report");
  assert.deepEqual(P.tabs(), ["series", "report"], "once");
  P.enableTab("nonsense");
  assert.equal(P.normalizeTab("nonsense"), "series", "only known tabs can be enabled");
  assert.equal(P.normalizeTab(null), "series");
});

test("the Report tab's state line: unsaved changes, else when and by whom it was saved", () => {
  const R = require("../src/viewer/report-tab.js");
  const at = new Date(2026, 11, 12, 14, 2).toISOString(); // 14:02 local time
  assert.equal(R.stateText({ dirty: false, saved: { savedAt: at, by: "Ana" } }), "Saved 14:02 by Ana");
  assert.equal(R.stateText({ dirty: true, saved: { savedAt: at, by: "Ana" } }), "Unsaved changes");
  assert.equal(R.stateText({ dirty: false, saved: null }), "");
  assert.equal(R.stateText({ dirty: false, saved: { savedAt: "nope", by: "" } }), "Saved");
  // Another user's held report: never labelled as this user's saved one.
  assert.equal(R.stateText({ dirty: false, saved: { savedAt: at, by: "Bo" }, held: "Ana Lee" }), "Ana Lee's unsaved report: held, not yours");
  assert.equal(R.stateText({ dirty: false, queued: true, saved: { savedAt: at, by: "Ana" } }), "Saving...", "on its way to the server");
  assert.equal(R.stateText({ dirty: true, queued: true, saved: null }), "Unsaved changes", "typed since");
  assert.equal(R.stateText({ dirty: true, failed: "the disk is full", saved: null }), "Not saved: the disk is full");
  assert.equal(R.init({}), false, "no page under node");
});

test("measurements by the stored object that they are in: those of none first", () => {
  const { byFile } = require("../src/viewer/findings-panel.js");
  const [a, b, c, d] = [{ id: 1, gsps: "1.2" }, { id: 2 }, { id: 3, gsps: "1.3" }, { id: 4, gsps: "1.2" }];
  assert.deepEqual(byFile([a, b, c, d]), [{ sop: "", records: [b] }, { sop: "1.2", records: [a, d] }, { sop: "1.3", records: [c] }]);
  assert.deepEqual(byFile([a]), [{ sop: "1.2", records: [a] }]);
  assert.deepEqual(byFile([]), []);
  // Two files of one presentation state are one row.
  const { byObject } = require("../src/viewer/findings-panel.js");
  const state = { sop: "1.2", sops: ["1.2", "1.3"] };
  assert.deepEqual(byObject(byFile([a, b, c, d]), [state]), [{ sop: "", object: null, records: [b] }, { sop: "1.2", object: state, records: [a, d, c] }]);
  assert.deepEqual(byObject(byFile([c]), []), [{ sop: "1.3", object: null, records: [c] }]);
});
