// Versions of one record from two places (src/viewer/record-versions.js).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const V = require("../src/viewer/record-versions.js");

const content = (r) => JSON.stringify(r.points);
const of = (id, points, rev, more) => ({ id, record: { id, points }, ...(rev ? { rev } : {}), ...more });
const merged = (a, b, gone) => V.mergeRecords(a, b, gone || {}, content);
const brief = (list) => list.map((v) => [v.id, v.record.points]);

test("order: by the counters alone; two that each lack something of the other are beside each other", () => {
  const order = (a, b, ga, gb) => V.order({ id: "m", rev: a, gsps: ga }, { id: "m", rev: b, gsps: gb });
  assert.equal(order({ a: 2 }, { a: 1 }), "after");
  assert.equal(order({ a: 1 }, { a: 1, b: 1 }), "before");
  assert.equal(order({ a: 2 }, { a: 1, b: 1 }), "beside");
  assert.equal(order({ a: 1 }, { a: 1 }), "same");
  // Made from what is in object G: later than it, however often that was changed before it was saved.
  assert.equal(order({ G: 1, b: 1 }, { a: 5 }, null, "G"), "after");
  assert.equal(order({ a: 5 }, { G: 1, b: 1 }, "G", null), "before");
  assert.equal(order({ b: 1 }, { a: 5 }, null, "G"), "beside");
  // What is saved in an object that the change knows nothing of (it counts what it was made from) is beside it, whoever asks first.
  assert.equal(order({}, { G: 1, b: 1 }, "H", null), "beside");
  assert.equal(order({ G: 1, b: 1 }, {}, null, "H"), "beside");
  assert.equal(order({}, { G: 1, b: 1 }, "G", null), "before");
  assert.equal(order({}, { time: 5 }, "G", null), "before");
  // Without counters: the time, as it was.
  assert.equal(V.order({ id: "m", at: 5 }, { id: "m", at: 3 }), "after");
  assert.equal(V.order({ rev: { time: 3, a: 1 }, at: 1 }, { at: 3 }), "after");
});

test("mergeRecords: the later version, or both with an id each and a word of it; merging again adds nothing", () => {
  const p = [[1, 1]];
  const q = [[2, 2]];
  assert.deepEqual(brief(merged([of("m", p, { a: 1 })], [of("m", q, { a: 1, b: 1 })])), [["m", q]]);
  const both = merged([of("m", p, { a: 2 })], [of("m", q, { a: 1, b: 1 })]);
  assert.equal(both.length, 2);
  assert.deepEqual(both[0].record, { id: "m", points: p });
  assert.equal(both[1].record.versionOf, "m");
  assert.equal(V.rootOf(both[1].id), "m");
  assert.deepEqual(brief(merged(both, both)), brief(both));
  assert.deepEqual(brief(merged([of("m", p, { a: 2 })], both)), brief(both));
  const other = merged([of("m", q, { a: 1, b: 1 })], both);
  assert.deepEqual(other.map((v) => v.record.points), [q, p], "the same two");
  assert.equal(merged([of("m", p, { a: 2 })], other).length, 2);
  // A later change of one of them replaces that one, whatever its id.
  const on = merged([of("m", p, { a: 2 })], [of(both[1].id, [[3, 3]], { a: 1, b: 2 })]);
  assert.deepEqual(merged(on, both).map((v) => v.record.points), [p, [[3, 3]]]);
  // The same made in two places is one.
  assert.deepEqual(merged([of("m", p, { a: 1 })], [of("m", p, { b: 1 })]).map((v) => [v.id, v.rev]), [["m", { a: 1, b: 1 }]]);
  assert.equal(merged([of("m", p, { a: 1 })], [of("m", p, { a: 1 }, { gsps: "G" })])[0].gsps, "G");
});

test("mergeRecords: two versions that one list has are never taken for one another, saved or not", () => {
  const [p, q, r] = [[[1, 1]], [[2, 2]], [[3, 3]]];
  const fork = merged([of("m", p, { a: 2 })], [of("m", q, { a: 1, b: 1 })])[1].id;
  const saved = [of("m", p, null, { gsps: "K" }), of(fork, q, null, { gsps: "K" })];
  assert.deepEqual(brief(merged(saved, [])), brief(saved));
  assert.deepEqual(brief(merged(saved, saved)), brief(saved));
  // One of them changed since, in either list.
  const changed = [of("m", r, { K: 1, "t/m": 1 }), saved[1]];
  for (const lists of [[changed, saved], [saved, changed]]) assert.deepEqual(brief(merged(...lists)).sort(), brief(changed).sort());
  assert.deepEqual(brief(merged([changed[0]], saved)).sort(), brief(changed).sort(), "not known there");
  // One of them deleted since: the other one isn't.
  const gone = { m: { rev: { [V.storedIn(fork, "K")]: 1, [`t/${fork}`]: 1 } } };
  assert.deepEqual(brief(merged(saved, saved, gone)), [["m", p]]);
  assert.deepEqual(brief(merged(changed, saved, gone)), [["m", r]]);
});

test("mergeRecords: two saved versions of different objects are both kept, with the id the study gives them", () => {
  const list = merged([of("m", [[1, 1]], null, { gsps: "G" })], [of("m", [[2, 2]], null, { gsps: "H" })]);
  assert.deepEqual(list.map((v) => v.id), ["m", V.versionId("m", "H")]);
  assert.equal(V.rootOf(list[1].id), list[1].id, "a record of its own");
});

test("deletions: they take what they knew of, and nothing else", () => {
  const gone = { m: { rev: { a: 2 }, at: 1 } };
  const left = (v) => merged([], [v], gone).length;
  assert.equal(left(of("m", [], { a: 1 })), 0);
  assert.equal(left(of("m", [], { a: 2 })), 0);
  assert.equal(left(of("m", [], { a: 1, b: 1 })), 1);
  assert.equal(left(of("m", [], { a: 3 })), 1, "made again");
  assert.equal(left(of("m", [], null, { gsps: "G" })), 1, "an object it didn't know");
  assert.equal(merged([], [of("m", [], { x: 1 }, { gsps: "G" })], { m: { rev: { G: 1, a: 1 } } }).length, 0);
  const two = merged([of("m", [[1, 1]], { a: 2 })], [of("m", [[2, 2]], { b: 1 })]);
  assert.deepEqual(brief(merged([], two, { m: { rev: { a: 2, c: 1 } } })), [[two[1].id, [[2, 2]]]], "one of two versions");
  assert.deepEqual(V.joinGone(gone, { m: { rev: { b: 1 }, at: 3 }, n: { rev: { b: 1 }, at: 1 } }), { m: { rev: { a: 2, b: 1 }, at: 3 }, n: { rev: { b: 1 }, at: 1 } });
  assert.deepEqual(V.fresh({ m: { rev: {}, at: 1 }, n: { rev: {}, at: V.EXPIRE_MS } }, V.EXPIRE_MS + 2), { n: { rev: {}, at: V.EXPIRE_MS } });
});
