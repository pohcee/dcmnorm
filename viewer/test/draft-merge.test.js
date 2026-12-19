// Two copies of one user's unsaved work as one (src/viewer/draft-merge.js).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const V = require("../src/viewer/record-versions.js");
const { mergeEntries, hasWork } = require("../src/viewer/draft-merge.js");

const keyOf = (item) => `${item.sop}:${item.frame || 0}`;
const mark = (id, x) => ({ id, type: "arrow", points: [[x, x], [0, 0]], text: "", sop: "1.2", series: "1", frame: 1 });
const token = (x) => V.markToken(mark("m", x));
// {id: [x of every state]}: a measurement part whose records have the last one.
function marks(all, more) {
  const part = { records: [], hist: {}, gsps: {}, changedAt: {}, ...more };
  for (const [id, xs] of Object.entries(all)) {
    part.records.push(mark(id, xs.at(-1)));
    part.hist[id] = xs.map(token);
  }
  return part;
}
const entry = (measurements, more) => ({ parts: measurements ? { measurements } : {}, changedAt: 1, ...more });
const merge = (a, b, opts) => mergeEntries(a, b, { keyOf, ...opts });
const shown = (e) => ((e.parts.measurements || {}).records || []).map((r) => r.points[0][0]).sort();

test("measurements: what one side lacks is not deleted by that, whichever side it is", () => {
  const [a, b] = [entry(marks({ m: [1] })), entry(marks({ n: [2] }))];
  assert.deepEqual(shown(merge(a, b)), [1, 2]);
  assert.deepEqual(shown(merge(b, a)), [1, 2]);
  assert.deepEqual(shown(merge(a, entry(null))), [1]);
});

test("measurements: the later version, or both with an id each; merging again adds nothing", () => {
  assert.deepEqual(shown(merge(entry(marks({ m: [1] })), entry(marks({ m: [1, 2] })))), [2]);
  assert.deepEqual(shown(merge(entry(marks({ m: [1, 2] })), entry(marks({ m: [1] })))), [2]);
  const [a, b] = [entry(marks({ m: [1, 2] })), entry(marks({ m: [1, 3] }))];
  const both = merge(a, b);
  assert.deepEqual(shown(both), [2, 3]);
  const ids = both.parts.measurements.records.map((r) => r.id);
  assert.deepEqual(ids, ["m", V.versionId("m", token(3))]);
  for (const again of [merge(a, both), merge(both, b), merge(merge(b, a), both)]) {
    assert.deepEqual(shown(again), [2, 3]);
  }
  // A later change of one of them replaces that one, whatever its id.
  assert.deepEqual(shown(merge(both, entry(marks({ x: [9], [ids[1]]: [1, 3, 4] })))), [2, 4, 9]);
  // The same made in two places is one.
  assert.deepEqual(shown(merge(entry(marks({ m: [1, 2] })), entry(marks({ m: [5, 2] })))), [2]);
});

test("measurements: a deletion takes the version that it names, from either side", () => {
  const gone = { measurements: { m: [{ h: [token(1), `-${token(1)}`], at: 1 }] } };
  const a = entry(null, { gone });
  for (const [x, y] of [[a, entry(marks({ m: [1], n: [7] }))], [entry(marks({ m: [1], n: [7] })), a]]) {
    const e = merge(x, y);
    assert.deepEqual(shown(e), [7]);
    assert.deepEqual(e.gone, gone, "told on");
  }
  assert.deepEqual(shown(merge(a, entry(marks({ m: [1, 2] })))), [2], "changed meanwhile: another version");
  const again = entry({ ...marks({ m: [1] }), hist: { m: [token(1), `-${token(1)}`, token(1)] } });
  const e = merge(a, again);
  assert.deepEqual([shown(e), e.gone], [[1], undefined], "made again");
});

test("measurements: what this viewer has saved isn't brought back, a later version of it is", () => {
  const settled = { measurements: [{ root: "m", h: [token(1), token(2)] }] };
  assert.deepEqual(shown(merge(entry(null), entry(marks({ m: [1] })), { settled })), []);
  assert.deepEqual(shown(merge(entry(null), entry(marks({ m: [1, 2] })), { settled })), []);
  assert.deepEqual(shown(merge(entry(null), entry(marks({ m: [1, 2, 3] })), { settled })), [3]);
  assert.deepEqual(shown(merge(entry(null), entry(marks({ m: [1, 4] })), { settled })), [4]);
});

test("a draft without histories shows too much rather than too little", () => {
  const old = (x) => entry({ records: [mark("m", x)], changedAt: { m: 5 } });
  assert.deepEqual(shown(merge(old(1), old(2))), [1, 2]);
  assert.deepEqual(shown(merge(old(1), old(1))), [1]);
  const items = (sops) => sops.map((sop) => ({ sop, frame: null }));
  const images = (...sops) => ({ parts: { keyImages: { items: items(sops) } }, changedAt: 1 });
  assert.deepEqual(merge(images("1"), images("2")).parts.keyImages.items.map((i) => i.sop), ["1", "2"]);
});

test("key images: the union, without those whose deletion one side names", () => {
  const part = (sops, hist) => ({ items: sops.map((sop) => ({ sop, frame: null })), hist });
  const gone = { keyImages: { "2:0": [{ h: ["k", "-k"], at: 1 }] } };
  const a = { parts: { keyImages: part(["1"], {}) }, changedAt: 2, gone };
  const b = { parts: { keyImages: part(["1", "2", "3"], {}) }, changedAt: 1 };
  assert.deepEqual(merge(a, b).parts.keyImages.items.map((i) => i.sop), ["1", "3"]);
  assert.deepEqual(merge(b, a).parts.keyImages.items.map((i) => i.sop), ["1", "3"]);
  const again = { parts: { keyImages: part(["2"], { "2:0": ["k", "-k", "k"] }) }, changedAt: 1 };
  assert.deepEqual(merge(a, again).parts.keyImages.items.map((i) => i.sop), ["1", "2"], "marked again");
});

test("report: a text the other was made from goes; of two others the later is shown, the other kept", () => {
  const text = (findings, hist, changedAt) => ({
    parts: { report: { findings, impression: "", hist, changedAt } },
    changedAt,
  });
  const t = (findings) => V.reportToken({ findings, impression: "", measurementIds: null });
  const one = merge(text("one", [t("one")], 9), text("one two", [t("one"), t("one two")], 5));
  assert.equal(one.parts.report.findings, "one two", "by what it was made from, not by a clock");
  assert.equal(one.previousReport, undefined);
  const two = merge(text("mine", [t("x"), t("mine")], 5), text("theirs", [t("x"), t("theirs")], 9));
  assert.equal(two.parts.report.findings, "theirs");
  assert.deepEqual(two.previousReport.map((r) => r.findings), ["mine"]);
  assert.equal(two._merge.reportKept, true);
  assert.equal(merge(text("mine", [t("mine")], 5), two).previousReport.length, 1, "once");
  const joined = text("both", [t("mine"), t("theirs"), t("both")], 1);
  assert.equal(merge(joined, two).previousReport, undefined, "made from both");
});

test("an entry with notes alone has no work", () => {
  assert.equal(hasWork({ parts: {}, gone: { measurements: {} } }), false);
  assert.equal(hasWork(entry(marks({ m: [1] }))), true);
  assert.equal(hasWork({ parts: {}, previousReport: [{}] }), true);
});
