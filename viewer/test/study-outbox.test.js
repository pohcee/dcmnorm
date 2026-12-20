// What is on its way to the server, as plain data (src/viewer/study-outbox.js).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Outbox = require("../src/viewer/study-outbox.js");

const item = (sop, more = {}) => ({
  sop, study: "1.2", series: "1.2.3", kind: "gsps", part: "measurements", user: "ana", state: "queued", error: "", supersedes: [], marker: {}, records: null, ids: [], kept: null,
  object: { kind: "gsps", sopInstanceUid: sop, studyUid: "1.2", seriesUid: "1.2.3", bytes: new Uint8Array([1, 2, 3]), suggestedPath: "" }, at: 10, listedAt: 0, unsure: false, unseen: false, shown: false, ...more,
});
const items = (...list) => new Map(list.map((i) => [i.sop, i]));
const none = () => false;
const part = { records: [] };
const draft = (outbox, more = {}) => ({ v: 2, users: { ana: { parts: { measurements: part }, changedAt: 1, outbox, ...more } } });
const word = (state, more = {}) => ({ state, at: 20, ...more });

test("an item survives the draft, its bytes too", () => {
  const given = Outbox.toDraft(item("a", { state: "sending", ids: ["m"] }));
  const back = Outbox.fromDraft(JSON.parse(JSON.stringify(given)), "ana", "1.2");
  assert.deepEqual([back.sop, back.state, back.at, back.unseen, [...back.object.bytes], back.ids], ["a", "sending", 10, true, [1, 2, 3], ["m"]]);
  assert.equal(Outbox.fromDraft({ ...given, state: "other", bytes: "%" }, "ana", "1.2").state, "queued");
});

test("two tabs: the bytes are whoever's has them, the state is the one said last", () => {
  const stored = new Map([["ana", [Outbox.toDraft(item("a", { state: "failed", error: "full", at: 30 })), Outbox.toDraft(item("b", { at: 5 })), Outbox.toDraft(item("gone"))]]]);
  const own = items(item("a", { object: null }), item("b", { state: "failed", error: "no", at: 9 }));
  const entries = {};
  const changed = Outbox.mergeOutboxes(entries, stored, own, (sop) => sop === "gone");
  assert.deepEqual(changed.map((i) => i.sop), ["a"]);
  assert.deepEqual([own.get("a").state, own.get("a").error, !!own.get("a").object], ["failed", "full", true]);
  assert.deepEqual(entries.ana.outbox.map((i) => [i.sop, i.state, !!i.bytes]), [["a", "failed", true], ["b", "failed", true]]);
});

test("which of two states is the newer one is told by the sending and by who said it, not by the time", () => {
  const order = [
    { state: "sending", n: 1 }, { state: "queued", n: 1 }, { state: "failed", n: 1 },
    { state: "failed", n: 2, again: true }, { state: "queued", n: 2 }, { state: "failed", n: 2 }, { state: "stored", n: 1 },
  ];
  order.forEach((a, i) => order.forEach((b, j) => assert.equal(Outbox.beats(a, b), i > j, `${JSON.stringify(a)} over ${JSON.stringify(b)}`)));
  assert.equal(Outbox.beats({ state: "failed", unsure: true }, { state: "sending", n: 1 }), false, "only that nobody knows");
  assert.equal(Outbox.beats({ state: "failed" }, { state: "queued", n: 1 }), true, "a draft without the number: the first sending");
  assert.equal(Outbox.beats({ state: "failed" }, { state: "queued", n: 2 }), false);
  for (const [mine, theirs, left] of [[1, 1e15, "failed"], [1e15, 1, "failed"]]) {
    const own = items(item("a", { state: "failed", error: "full", at: mine }), item("b", { at: mine }));
    const entries = {};
    Outbox.mergeOutboxes(entries, new Map([["ana", [Outbox.toDraft(item("a", { at: theirs })), Outbox.toDraft(item("b", { state: "failed", error: "full", at: theirs }))]]]), own, none);
    assert.deepEqual([...own.values(), ...entries.ana.outbox].map((i) => i.state), [left, left, left, left]);
  }
  // What the host just said is of the newest sending, though this tab didn't know of that one.
  const own = items(item("a", { state: "failed", error: "full", news: {} }));
  const entries = {};
  Outbox.mergeOutboxes(entries, new Map([["ana", [Outbox.toDraft(item("a", { n: 2 }))]]]), own, none);
  assert.deepEqual([entries.ana.outbox[0].state, entries.ana.outbox[0].n], ["failed", 2]);
  // Sent again here, now: later than any sending that the draft has, once; a later one of another tab's then counts.
  const again = items(item("a", { state: "failed", error: "full", again: true, n: 2, sent: 2, raise: true }));
  const theirs = (n) => new Map([["ana", [Outbox.toDraft(item("a", { state: "failed", error: "full", n }))]]]);
  Outbox.mergeOutboxes({}, theirs(3), again, none);
  assert.deepEqual([again.get("a").n, again.get("a").sent, again.get("a").again], [4, 4, true]);
  Outbox.mergeOutboxes({}, theirs(5), again, none);
  assert.deepEqual([again.get("a").n, again.get("a").sent, again.get("a").again], [5, 4, false]);
  // An answer to an older sending takes nothing back; the host's word does.
  const draftOf = (more) => draft([Outbox.toDraft(item("a", more))]);
  const said = (w) => new Map([["a", w]]);
  assert.equal(Outbox.applyToDraft(draftOf({ state: "failed", error: "full" }), said(word("queued", { n: 1, at: 1e15 }))), undefined);
  assert.equal(Outbox.applyToDraft(draftOf({ state: "failed", error: "full" }), said(word("queued", { n: 2, at: 0 }))).users.ana.outbox[0].state, "queued");
  assert.deepEqual(Outbox.applyToDraft(draftOf({ n: 3 }), said(word("failed", { at: 0 }))).users.ana.outbox.map((i) => [i.state, i.n]), [["failed", 3]]);
});

test("what is said goes into the stored draft; \"stored\" is the last word, and what its part has as unsaved keeps it known", () => {
  const a = Outbox.toDraft(item("a"));
  const said = (w) => new Map([["a", w]]);
  assert.equal(Outbox.applyToDraft(draft([a]), new Map([["x", word("failed")]])), undefined);
  assert.equal(Outbox.applyToDraft(draft([{ ...a, state: "failed", error: "full" }]), said(word("failed", { error: "full" }))), undefined, "said before");
  const failed = Outbox.applyToDraft(draft([{ ...a, listedAt: 4 }]), said(word("failed", { error: "full" }))).users.ana.outbox[0];
  assert.deepEqual([failed.state, failed.error, failed.at, failed.listedAt, !!failed.bytes], ["failed", "full", 20, undefined, true]);
  assert.equal(Outbox.applyToDraft(draft([a], { clean: ["measurements"] }), said(word("stored"))), null);
  const known = Outbox.applyToDraft(draft([a]), said(word("stored")));
  assert.deepEqual([known.users.ana.outbox[0].state, known.users.ana.outbox[0].bytes], ["stored", undefined]);
  assert.equal(Outbox.applyToDraft(known, said(word("failed", { error: "late" }))), undefined);
  assert.deepEqual(Outbox.applyToDraft(draft([a]), said(word("gone"))).users.ana, { parts: { measurements: part }, changedAt: 1 });
  const others = { ...draft([a]), users: { ...draft([a]).users, bo: { parts: {}, changedAt: 1, outbox: [Outbox.toDraft(item("b"))] } } };
  assert.deepEqual(Outbox.applyToDraft(others, said(word("gone"))).users.bo, others.users.bo);
});

test("what doesn't fit is left out; an entry with nothing in it goes", () => {
  const entries = { ana: { parts: {}, outbox: [{ sop: "a", part: null }] }, bo: { parts: { report: {} }, clean: ["report"], outbox: [{ sop: "b", part: "report" }] } };
  assert.deepEqual(Outbox.cutOutboxes(entries, () => true).less, false);
  const cut = Outbox.cutOutboxes(entries, none);
  assert.equal(cut.less, true);
  assert.deepEqual(JSON.parse(JSON.stringify(cut.entries)), { bo: { parts: { report: {} } } }, "the report is unsaved work again");
});

test("one known to be stored is forgotten after a while", () => {
  const entry = { parts: { measurements: part }, changedAt: 1, clean: ["measurements"], outbox: [{ ...Outbox.toDraft(item("a")), state: "stored", at: 1000 }] };
  assert.equal(Outbox.unexpired(entry, 2000), entry);
  assert.equal(Outbox.unexpired(entry, 2000 + Outbox.LISTED_MS), null);
});

test("what is remembered of deletions keeps an entry, and goes after a while", () => {
  const gone = { measurements: { m: [{ h: ["x", "-x"], at: 1000 }], n: [{ h: ["y", "-y"], at: 5000 }] } };
  const entry = { parts: {}, changedAt: 1, gone };
  assert.deepEqual(Outbox.pruned(entry), entry);
  assert.deepEqual(Outbox.unexpired(entry, 2000), entry);
  assert.deepEqual(Outbox.unexpired(entry, 2000 + Outbox.LISTED_MS), { parts: {}, changedAt: 1, gone: { measurements: { n: gone.measurements.n } } });
  assert.equal(Outbox.unexpired(entry, 6000 + Outbox.LISTED_MS), null);
  assert.deepEqual(Outbox.unexpired({ ...entry, parts: { measurements: part } }, 6000 + Outbox.LISTED_MS), { parts: { measurements: part }, changedAt: 1 });
  const cut = Outbox.cutOutboxes({ ana: { ...entry, outbox: [{ sop: "a", part: null }] } }, none);
  assert.deepEqual(JSON.parse(JSON.stringify(cut.entries)), { ana: entry });
});
