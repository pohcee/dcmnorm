"use strict";
// The date format (src/viewer/date-format.js): one place every date the viewer shows goes through.
const test = require("node:test");
const assert = require("node:assert/strict");
const DVDateFormat = require("../src/viewer/date-format.js");

test.beforeEach(() => DVDateFormat.set("YYYY-MM-DD"));

test("the default is YYYY-MM-DD, as before", () => {
  assert.equal(DVDateFormat.get(), "YYYY-MM-DD");
  assert.equal(DVDateFormat.format("20261201"), "2026-12-01");
});

test("each format writes the same date its own way", () => {
  assert.equal(DVDateFormat.set("YYYYMMDD"), true);
  assert.equal(DVDateFormat.format("20261201"), "20261201");
  assert.equal(DVDateFormat.set("MM/DD/YYYY"), true);
  assert.equal(DVDateFormat.format("20261201"), "12/01/2026");
  assert.equal(DVDateFormat.get(), "MM/DD/YYYY");
});

test("partial and malformed dates are shown as stored", () => {
  for (const stored of ["2026", "202612", "2026-12-01", "2026.12.01", "20261301", "20261232", "20260001", "20260100", "2026120a", "202612011", " 20261201", "junk"]) {
    for (const f of ["YYYYMMDD", "YYYY-MM-DD", "MM/DD/YYYY"]) {
      DVDateFormat.set(f);
      assert.equal(DVDateFormat.format(stored), stored, `${stored} as ${f}`);
    }
  }
});

test("a missing date is an empty string; a number is stored text", () => {
  assert.equal(DVDateFormat.format(undefined), "");
  assert.equal(DVDateFormat.format(null), "");
  assert.equal(DVDateFormat.format(20261201), "2026-12-01");
});

test("an unknown format is refused and the current one stays", () => {
  const warned = [];
  const was = console.warn;
  console.warn = (m) => warned.push(String(m));
  try {
    assert.equal(DVDateFormat.set("DD.MM.YYYY"), false);
  } finally {
    console.warn = was;
  }
  assert.equal(DVDateFormat.get(), "YYYY-MM-DD");
  assert.match(warned.join(), /DD\.MM\.YYYY/);
});

test("onChange runs when the format changes, not when it is set to what it is", () => {
  const seen = [];
  const off = DVDateFormat.onChange((f) => seen.push(f));
  DVDateFormat.set("YYYY-MM-DD");
  DVDateFormat.set("MM/DD/YYYY");
  off();
  DVDateFormat.set("YYYYMMDD");
  assert.deepEqual(seen, ["MM/DD/YYYY"]);
});

test("the day must exist in its month: 20260231 is shown as stored, 20240229 is a date, 20260229 is not", () => {
  assert.equal(DVDateFormat.format("20260231"), "20260231");
  assert.equal(DVDateFormat.format("20260431"), "20260431");
  assert.equal(DVDateFormat.format("20240229"), "2024-02-29");
  assert.equal(DVDateFormat.format("20260229"), "20260229");
  assert.equal(DVDateFormat.format("21000229"), "21000229");
  assert.equal(DVDateFormat.format("20000229"), "2000-02-29");
  assert.equal(DVDateFormat.format("00500101"), "0050-01-01");
});

test("DD/MM/YYYY writes the day first; what isn't a whole date is still shown as stored", () => {
  assert.equal(DVDateFormat.set("DD/MM/YYYY"), true);
  assert.equal(DVDateFormat.get(), "DD/MM/YYYY");
  assert.equal(DVDateFormat.format("20261201"), "01/12/2026");
  assert.equal(DVDateFormat.format("20240229"), "29/02/2024");
  for (const stored of ["2026", "20230229", "20261301", "2026.12.01"]) assert.equal(DVDateFormat.format(stored), stored);
});
