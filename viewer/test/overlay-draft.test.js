"use strict";
// Where a value of a rule goes as the editor of the text on the images moves it (src/config/overlay-draft.js).
const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../src/config/overlay-draft.js");
const T = (tag) => ({ tag });
const V = (value) => ({ value });
const said = (rule) => Object.fromEntries(Object.entries(rule.corners).map(([id, lines]) => [id, lines.map((line) => line.map((v) => v.value || v.tag || v.text).join(" ")).join(" / ")]));

test("a value is put on a line, on a new one, and is only once in the rule where the pane has it once", async () => {
  const { put, remove, takeCorner } = await load();
  const rule = { corners: { bl: [[V("window")]] } };
  assert.deepEqual(put(rule, T("KVP"), { corner: "bl", line: 0 }), { corner: "bl", line: 0, index: 1 });
  assert.deepEqual(put(rule, T("EchoTime"), { corner: "bl", line: 0, index: 0 }), { corner: "bl", line: 0, index: 0 });
  assert.deepEqual(put(rule, T("PatientID"), { corner: "bl", line: 0, isNew: true }), { corner: "bl", line: 0, index: 0 });
  assert.deepEqual(put(rule, V("window"), { corner: "tr" }), { corner: "tr", line: 0, index: 0 });
  assert.deepEqual(said(rule), { bl: "PatientID / EchoTime KVP", tr: "window" });
  // The notes keep a line of their own.
  put(rule, V("notes"), { corner: "bl", line: 0 });
  assert.deepEqual(put(rule, T("StationName"), { corner: "bl", line: 1 }), { corner: "bl", line: 2, index: 0 });
  assert.equal(said(rule).bl, "PatientID / notes / StationName / EchoTime KVP");
  remove(rule, { corner: "bl", line: 0, index: 0 });
  assert.equal(said(rule).bl, "notes / StationName / EchoTime KVP");
  takeCorner(rule, "br", [[V("zoom"), V("window")], [V("notes")]]);
  assert.equal(said(rule).br, "zoom");
});

test("no room: nothing changes", async () => {
  const { put } = await load();
  const full = { corners: { tl: [Array.from({ length: 6 }, (_, i) => T(`T${i}`))], tr: Array.from({ length: 8 }, () => [T("A")]) } };
  const before = JSON.stringify(full);
  assert.equal(put(full, T("X"), { corner: "tl", line: 0 }), null);
  assert.equal(put(full, T("X"), { corner: "tr" }), null);
  assert.equal(JSON.stringify(full), before);
});

test("the arrows reach every place", async () => {
  const { step, placeOf } = await load();
  const value = T("X");
  const rule = { corners: { tl: [[V("series")]], bl: [[T("A"), value], [T("B")]] } };
  const go = (way) => (step(rule, placeOf(rule, value), way), said(rule));
  assert.equal(go("left").bl, "X A / B");
  assert.equal(go("right").bl, "A X / B");
  assert.equal(go("down").bl, "A / X / B");
  assert.equal(go("down").bl, "A / X B");
  assert.equal(go("up").bl, "A / X / B");
  assert.equal(go("up").bl, "A X / B");
  assert.equal(go("up").bl, "X / A / B");
  assert.deepEqual(go("up"), { tl: "series / X", bl: "A / B" });
  assert.deepEqual(go("right"), { tl: "series", bl: "A / B", tr: "X" });
  assert.deepEqual(go("down"), { tl: "series", bl: "A / B", tr: "", br: "X" });
  assert.equal(step(rule, placeOf(rule, value), "down"), null);
});

test("a line of one value that is dropped on itself, or right beside itself, stays", async () => {
  const { put } = await load();
  const A = T("A");
  const rule = { corners: { bl: [[A], [T("B")], [T("C")]] } };
  for (const to of [{ line: 0 }, { line: 0, isNew: true }, { line: 1, isNew: true }]) {
    assert.deepEqual(put(rule, A, { corner: "bl", ...to }), { corner: "bl", line: 0, index: 0 }, JSON.stringify(to));
    assert.equal(said(rule).bl, "A / B / C");
  }
  put(rule, A, { corner: "bl", line: 2, isNew: true });
  assert.equal(said(rule).bl, "B / A / C");
});
