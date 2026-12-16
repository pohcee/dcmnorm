// The sidebar tabs' pure part (src/viewer/findings-panel.js): which tabs exist. "report" only once the report tab enabled it.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

test("normalizeTab: report is series until enableTab(\"report\"), then report", () => {
  delete require.cache[require.resolve("../src/viewer/findings-panel.js")];
  const P = require("../src/viewer/findings-panel.js");
  assert.equal(P.normalizeTab("report"), "series");
  assert.equal(P.normalizeTab("findings"), "findings");
  assert.deepEqual(P.tabs(), ["series", "findings"]);
  P.enableTab("report");
  assert.equal(P.normalizeTab("report"), "report");
  assert.deepEqual(P.tabs(), ["series", "findings", "report"]);
  P.enableTab("report");
  assert.deepEqual(P.tabs(), ["series", "findings", "report"], "once");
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
