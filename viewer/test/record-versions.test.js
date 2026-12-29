// Versions of one record from several places: which was made from which (src/viewer/record-versions.js).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const V = require("../src/viewer/record-versions.js");

const v = (h, more) => ({ root: "m", h, ...more });
const states = (list) => list.map((x) => V.lastOf(x.h));

test("a token says what a measurement or a report says, and nothing else", () => {
  const m = { id: "a", type: "length", points: [[1, 2], [3, 4.00001]], text: "", sop: "1.2", series: "1", frame: 1 };
  m.cal = null;
  const token = V.markToken(m);
  assert.match(token, /^[0-9a-z]+$/);
  const same = V.markToken({ ...m, id: "b", at: 5, points: [[1, 2], [3, 4]] });
  assert.equal(same, token, "not its id, its time or a rounding");
  for (const other of [{ points: [[1, 2], [3, 5]] }, { text: "x" }, { sop: "1.3" }, { frame: 2 }, { allFrames: true }, { type: "arrow" }]) {
    assert.notEqual(V.markToken({ ...m, ...other }), token, JSON.stringify(other));
  }
  const report = V.reportToken({ findings: "a", impression: "", measurementIds: ["y", "x"] });
  assert.equal(V.reportToken({ findings: "a", measurementIds: ["x", "y"] }), report);
  const ids = (measurementIds) => V.reportToken({ findings: "a", measurementIds });
  assert.notEqual(ids(null), ids([]));
  assert.notEqual(V.reportToken({ findings: "", impression: "a" }), V.reportToken({ findings: "a", impression: "" }));
});

test("a version's id beside another is the same wherever it is made; its record's, however often it forks", () => {
  assert.equal(V.versionId("m", "k2"), "m~vk2");
  assert.equal(V.versionId("m~vk2", "k3"), "m~vk3");
  assert.equal(V.rootOf("m~vk2"), "m");
  assert.equal(V.rootOf("m~vk2~vk3"), "m");
  assert.equal(V.rootOf("a-b~c"), "a-b~c");
});

test("relation: the later one knows the other's last state; two that don't know of each other are beside", () => {
  assert.equal(V.relation(["a", "b"], ["a"]), "after");
  assert.equal(V.relation(["a"], ["a", "b"]), "before");
  assert.equal(V.relation(["a", "b"], ["a", "c"]), "beside");
  assert.equal(V.relation(["a", "b"], ["c", "b"]), "same", "they say the same, wherever it comes from");
  assert.equal(V.relation(["a", "-a"], ["a"]), "after");
  assert.equal(V.relation(["a", "-a"], ["a", "b"]), "beside", "a deletion names the version that it deleted");
  // Changed back, or made again after a deletion: another state than the first time.
  assert.equal(V.relation(["a", "b", "a"], ["a", "b"]), "after");
  assert.equal(V.relation(["a", "-a", "a"], ["a", "-a"]), "after");
  assert.equal(V.relation(["a", "-a"], ["a", "-a", "a"]), "before");
  assert.equal(V.relation([], ["a"]), "before");
});

test("extend, deleted and join keep every state, and the last one last", () => {
  assert.deepEqual(V.extend(["a"], "a"), ["a"]);
  assert.deepEqual(V.extend(["a"], "b"), ["a", "b"]);
  assert.deepEqual(V.deleted(["a"]), ["a", "-a"]);
  assert.deepEqual(V.deleted(["a", "-a"]), ["a", "-a"]);
  assert.deepEqual(V.deleted([]), []);
  const joined = V.join(["a", "b"], ["a", "c"]);
  assert.equal(V.lastOf(joined), "b");
  assert.equal(V.relation(joined, ["a", "c"]), "after");
  assert.deepEqual(V.join(["a"], ["a", "-a", "a"]), ["a", "-a", "a"]);
  assert.deepEqual(V.join([], ["a"]), ["a"]);
  let long = ["first"];
  for (let i = 0; i < 1000; i += 1) long = V.extend(long, `t${i}`);
  assert.ok(long.length <= 200 && V.lastOf(long) === "t999");
});

test("mergeVersions: the later one, both of two that don't know of each other, one of two that say the same", () => {
  const merged = (...list) => V.mergeVersions(list, {});
  assert.deepEqual(states(merged(v(["a"]), v(["a", "b"]))), ["b"]);
  assert.deepEqual(states(merged(v(["a", "b"]), v(["a", "c"]))), ["b", "c"]);
  const one = merged(v(["a", "b"], { n: 1 }), v(["c", "b"], { n: 2 }));
  assert.equal(one.length, 1);
  assert.equal(one[0].n, 1);
  assert.equal(V.relation(one[0].h, ["c"]), "after", "it was made from both");
  // One that was made from both replaces both; merging again adds nothing.
  assert.deepEqual(states(merged(v(["a", "b"]), v(["a", "c"]), v(["a", "b", "c", "d"]))), ["d"]);
  const both = merged(v(["a", "b"]), v(["a", "c"]));
  assert.deepEqual(states(merged(...both, ...both)), ["b", "c"]);
  // Two records have nothing to do with each other.
  assert.equal(merged(v(["a"]), { root: "n", h: ["a", "b"] }).length, 2);
});

test("a deletion hides the version that it names and those that one was made from, and no other", () => {
  const notes = { m: [{ h: ["a", "b", "-b"], at: 1 }] };
  assert.equal(V.isOver(notes, v(["a"])), true);
  assert.equal(V.isOver(notes, v(["a", "b"])), true);
  assert.equal(V.isOver(notes, v(["a", "c"])), false);
  assert.equal(V.isOver(notes, v(["a", "b", "c"])), false);
  assert.equal(V.isOver(notes, { root: "n", h: ["a"] }), false);
  assert.deepEqual(states(V.mergeVersions([v(["a", "b"]), v(["a", "c"])], notes)), ["c"]);
  for (const bad of [null, undefined, { m: null }, { m: [null, {}, { h: [] }] }]) {
    assert.equal(V.isOver(bad, v(["a"])), false);
  }
});

test("notes: of two the one that knows more, both of two that don't; gone with a later version or after a week", () => {
  const [a, b] = [{ m: [{ h: ["a", "-a"], at: 1 }] }, { m: [{ h: ["b", "-b"], at: 5, saved: true }] }];
  assert.equal(V.mergeNotes(a, b).m.length, 2);
  const saved = { m: [{ h: ["a", "-a"], at: 3, saved: true }] };
  assert.deepEqual(V.mergeNotes(a, saved), saved);
  assert.deepEqual(V.mergeNotes(a, { m: [{ h: ["a", "-a", "a", "-a"], at: 2 }] }).m.map((n) => n.h.length), [4]);
  assert.deepEqual(V.mergeNotes(null, a), a);
  assert.deepEqual(V.notesLeft(a, [v(["a", "-a", "a"])]), {}, "made again");
  assert.deepEqual(V.notesLeft(a, [v(["a"])]), a);
  assert.deepEqual(V.fresh(V.mergeNotes(a, b), 3 + V.EXPIRE_MS), b);
});

// ---- stored objects ----

const obj = (sop, tokens, supersedes = [], more = {}) =>
  ({ sop, save: sop, supersedes, versions: tokens.map((token) => ({ root: "m", token })), ...more });
const read = (objects, notes) => {
  const l = V.lineage(objects, notes);
  return { heads: states(l.heads), gone: l.gone.map((g) => V.lastOf(g.h)), inForce: l.inForce, l };
};

test("lineage: in force by the markers; what a version was made from, by what its save replaced", () => {
  let r = read([obj("1", ["a"]), obj("2", ["b"], ["1"])]);
  assert.deepEqual([r.heads, r.gone, r.inForce], [["b"], [], ["2"]]);
  assert.deepEqual(r.l.heads[0].h, ["a", "b"]);
  // Two that replaced the same one: two versions, whatever their order.
  for (const list of [["2", "3"], ["3", "2"]]) {
    r = read([obj("1", ["a"]), ...list.map((sop) => obj(sop, [sop === "2" ? "b" : "c"], ["1"]))]);
    assert.deepEqual(r.heads.sort(), ["b", "c"]);
  }
  // Both stored in one object, and one of them deleted after that: the other stays.
  const both = [obj("1", ["a"]), obj("2", ["b"], ["1"]), obj("3", ["c"], ["1"]), obj("4", ["b", "c"], ["2", "3"])];
  r = read([...both, obj("5", ["c"], ["4"])]);
  assert.deepEqual([r.heads, r.gone], [["c"], ["-b"]]);
  // Unchanged in one save and changed in the other one: the changed one was made from it.
  r = read([obj("1", ["a"]), obj("2", ["a"], ["1"]), obj("3", ["b"], ["1"])]);
  assert.deepEqual(r.heads, ["b"]);
  assert.deepEqual(read([]).heads, []);
});

test("lineage: a saved deletion hides its version, kept unchanged beside it too; made again or changed, not", () => {
  let r = read([obj("1", ["a"]), obj("2", [], ["1"]), obj("3", ["a"], ["1"])]);
  assert.deepEqual([r.heads, r.gone, r.inForce], [[], ["-a"], ["2", "3"]]);
  r = read([obj("1", ["a"]), obj("2", [], ["1"]), obj("3", ["b"], ["1"])]);
  assert.deepEqual(r.heads, ["b"], "changed beside the deletion");
  r = read([obj("1", ["a"]), obj("2", [], ["1"]), obj("3", ["a"], ["2"])]);
  assert.deepEqual([r.heads, r.gone], [["a"], []]);
  // The parts of one save that name each other are one step; one that names itself doesn't hang.
  r = read([obj("1", ["a"], ["1"]), obj("2", ["b"], ["1", "3"], { save: "s" }), obj("3", [], ["2"], { save: "s" })]);
  assert.deepEqual([r.heads, r.inForce], [["b"], ["2", "3"]]);
  const each = read([obj("1", ["a"], ["2"]), obj("2", ["b"], ["1"])]);
  assert.deepEqual(each.heads, [], "each names the other: neither is in force");
});

test("lineage: stored beside a later one, saying what that one was made from: made again, both stay", () => {
  const r = read([obj("1", ["a"]), obj("2", ["b"], ["1"]), obj("3", ["b", "a"], ["2"])]);
  assert.deepEqual(r.heads.sort(), ["a", "b"]);
  assert.equal(V.relation(r.l.heads.find((x) => V.lastOf(x.h) === "a").h, ["a", "-a", "a"]), "same");
});

test("lineage: what a save says it deleted is deleted, also where its object for it isn't stored", () => {
  // Records a, b, c, d: one token each ("1"), a changed to "2".
  const of = (sop, list, supersedes, save, deleted) => ({
    sop, save, supersedes, deleted, versions: list.map(([root, token]) => ({ root, token })),
  });
  // Save 1 in two objects; save 2 changes a, deletes c and d, and only its object for the first one is stored.
  const objects = [
    of("1", [["a", "1"], ["c", "1"]], [], "s1"),
    of("2", [["b", "1"], ["d", "1"]], [], "s1"),
    of("3", [["a", "2"]], ["1"], "s2", [{ root: "c", token: "1" }, { root: "d", token: "1" }]),
  ];
  const heads = (list) => V.lineage(list).heads.map((v) => `${v.root}${v.token}`).sort();
  assert.deepEqual(heads(objects), ["a2", "b1"]);
  assert.deepEqual(V.lineage(objects).gone.map((g) => `${g.root}${V.lastOf(g.h)}`).sort(), ["c-1", "d-1"]);
  // Made again after it: not deleted.
  assert.deepEqual(heads([...objects, of("4", [["a", "2"], ["d", "1"]], ["3"], "s3")]), ["a2", "b1", "d1"]);
});

test("lineage: notes tell what a stored version was made from where the study can't", () => {
  const notes = { m: [{ h: ["a", "x", "b"], at: 1, saved: true }] };
  const r = read([obj("1", ["a"]), obj("2", ["b"], ["1"])], notes);
  assert.equal(V.relation(r.l.heads[0].h, ["a", "x"]), "after");
});

// ---- the notes of a part ----

test("the ledger: the user's deletions are withdrawn when it is made again, and done when a save has them", () => {
  const ledger = V.createLedger();
  ledger.remove("m", ["a"], 1);
  assert.equal(ledger.hides(v(["a"])), true);
  assert.equal(ledger.hides(v(["a", "b"])), false, "another version than the one that was deleted");
  ledger.settle([], [{ root: "m", h: ["a", "-a"] }]);
  assert.equal(ledger.hides(v(["a"])), false, "a saved one hides nothing that is stored");
  assert.equal(ledger.own().m[0].saved, true);
  assert.equal(ledger.withdraw([v(["a", "-a", "a"])]), true);
  assert.deepEqual(ledger.own(), {});
  // Another window's deletion is told on, and is not this user's doing here; a draft that is opened is.
  ledger.hear({ m: [{ h: ["a", "-a"], at: 1 }] });
  assert.equal(ledger.hides(v(["a"])), false);
  assert.deepEqual(ledger.laterNote(v(["a"])).h, ["a", "-a"]);
  ledger.open({ m: [{ h: ["a", "-a"], at: 1 }] });
  assert.equal(ledger.hides(v(["a"])), true);
  assert.equal(ledger.hadDraft("m", "a"), true);
  ledger.clear();
  assert.deepEqual([ledger.notes(), ledger.hadDraft("m", "a")], [{}, false]);
});
