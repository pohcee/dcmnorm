// What the Report tab makes of versions of a measurement and of several texts of the report (src/viewer/report-tab.js,
// pure helpers).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.DVMeasurements = require("../src/viewer/measurements.js");
const R = require("../src/viewer/report-tab.js");

const mine = { id: "a" };
const versions = [{ id: "m" }, { id: "m~v1", versionOf: "m" }];

test("of several versions of a measurement none is ticked by itself, and a report with two of them says so", () => {
  const all = [mine, ...versions, { id: "o", readOnly: true }];
  assert.deepEqual(R.defaultIds(all), ["a"]);
  assert.deepEqual(R.defaultIds([mine, versions[0]]), ["a", "m"], "one version is a measurement like any");
  const label = (r, ids) => R.versionLabel(r, all, ids);
  assert.equal(label(versions[0], ["a", "m", "m~v1"]), "one of 2 versions of one measurement");
  assert.equal(label(versions[1], ["a", "m", "m~v1"]), "one of 2 versions of one measurement");
  assert.equal(label(versions[0], ["a", "m"]), "", "the one that the reader chose");
  assert.equal(label(mine, ["a", "m", "m~v1"]), "");
});

test("another text of the report is shown as text, with what it is and the three ways to choose", () => {
  const other = {
    key: "k1",
    from: "study",
    findings: "<b>One</b>",
    impression: " ",
    measurementIds: ["a"],
    savedAt: new Date(2026, 11, 12, 14, 2).toISOString(),
  };
  const html = R.otherHtml(other);
  assert.match(html, /Another text of your report, saved 14:02/);
  assert.ok(html.includes("&lt;b&gt;One&lt;/b&gt;") && !html.includes("<b>"));
  assert.ok(!html.includes("Impression"), "nothing written there");
  assert.match(html, /1 measurement chosen/);
  assert.deepEqual(
    [...html.matchAll(/data-report-choose="(\w+)" data-report-other="k1"/g)].map((m) => m[1]),
    ["take", "keep", "join"],
  );
  assert.match(
    R.otherHtml({ ...other, from: "draft", savedAt: "" }),
    /Another unsaved text of your report, from a draft/,
  );
});
