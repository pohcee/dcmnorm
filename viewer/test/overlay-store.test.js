"use strict";
// Where the rules of the text on the images are kept (src/config/overlay-store.js): the host's store, or the reader's settings.
const test = require("node:test");
const assert = require("node:assert/strict");

const rule = (id, name = id) => ({ id, name, match: {}, corners: { tr: [[{ text: name }]] } });
const set = (...rules) => ({ version: 1, rules });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const names = (one) => one && one.rules.map((r) => r.name).join(" ");

async function open({ host, allow = {}, given = {}, deadlines, kept = {} } = {}) {
  const { overlayStore } = await import("../src/config/overlay-store.js");
  const [told, said] = [[], []];
  const map = new Map(Object.entries(kept));
  const storage = { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => void map.set(key, value) };
  const allowed = (name) => (name === "editOrgOverlays" ? !!allow[name] : allow[name] !== false);
  const store = overlayStore({ host, storage: () => storage, given: () => given, allowed, warn: (text) => said.push(text), deadlines, onChange: (event) => told.push(event) });
  await tick();
  return { store, told, said, map };
}

// A host with versions, as two windows see it.
function server(org = null, personal = null) {
  const held = { org: { set: org, version: 1 }, personal: { set: personal, version: 1 } };
  const listeners = new Set();
  return {
    held,
    tell: () => listeners.forEach((fn) => fn()),
    load: async () => structuredClone(held),
    save: async (scope, next, version) => {
      if (version !== held[scope].version) throw { status: 409, current: held[scope] };
      held[scope] = { set: next, version: version + 1 };
      return version + 1;
    },
    onChange: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  };
}

test("without a store of the host the reader's are a setting; the organisation's can't be saved", async () => {
  const { store, told, map } = await open({ allow: { editOrgOverlays: true } });
  assert.deepEqual([store.whyNot("personal"), store.whyNot("org")], ["", "no-store"]);
  await store.save("personal", set({ ...rule("a"), scope: "personal", locked: false }), null);
  assert.deepEqual(JSON.parse(map.get("dv-viewer-overlays")), set(rule("a")));
  assert.equal(names(store.sets().personal), "a");
  assert.deepEqual(told.map(({ scope, source }) => [scope, source]), [["personal", "viewer"]]);
  await assert.rejects(store.save("org", set(), null), { code: "not-allowed" });
  await assert.rejects(store.save("personal", set({ id: "x", corners: {} }), set(rule("a"))), { code: "not-valid" });
  assert.equal(names(store.own("personal")), "a");
});

test("two windows: each keeps the other's rules, and is told of a rule that both changed", async () => {
  const host = server(null, set(rule("a"), rule("b")));
  const [one, two] = [await open({ host }), await open({ host })];
  const found = one.store.own("personal");
  await one.store.save("personal", set(rule("a", "A"), rule("b")), found);
  await two.store.save("personal", set(rule("a"), rule("b"), rule("c")), found);
  assert.equal(names(host.held.personal.set), "A b c");
  assert.equal(names(two.store.sets().personal), "A b c");
  assert.equal(names(one.store.sets().personal), "A b");
  host.tell();
  await tick();
  assert.equal(names(one.store.sets().personal), "A b c");
  assert.deepEqual(one.told.at(-1).source, "store");

  await assert.rejects(two.store.save("personal", set(rule("a", "mine"), rule("b")), found), (error) => {
    assert.deepEqual([error.code, error.rules, names(error.current)], ["changed", ["a"], "A b c"]);
    return true;
  });
  assert.equal(names(host.held.personal.set), "A b c", "nothing is written over");
  await two.store.save("personal", set(rule("a", "mine"), rule("b")), found, { insist: true });
  assert.equal(names(host.held.personal.set), "mine b c");
});

test("a set that is stored between the load and the save is not written over", async () => {
  const host = server(null, set(rule("a")));
  const { save } = host;
  let first = true;
  host.save = async (...args) => {
    if (first) host.held.personal = { set: set(rule("a"), rule("late")), version: 7 };
    first = false;
    return save(...args);
  };
  const { store } = await open({ host });
  await store.save("personal", set(rule("a", "A")), set(rule("a")));
  assert.equal(names(host.held.personal.set), "A late");
  host.save = async () => { throw { status: 409 }; };
  await assert.rejects(store.save("personal", set(), set(rule("a", "A"))), { status: 409 });
});

test("what the host switches off or gives itself", async () => {
  const host = server(set(rule("site")), set(rule("mine")));
  const off = await open({ host, allow: { editOverlays: false, editOrgOverlays: true } });
  assert.deepEqual([names(off.store.sets().org), off.store.sets().personal], ["site", null]);
  assert.deepEqual([off.store.whyNot("personal"), off.store.whyNot("org")], ["off", "off"]);
  const plain = await open({ host });
  assert.deepEqual([plain.store.whyNot("personal"), plain.store.whyNot("org")], ["", "off"]);
  const both = await open({ host, given: { org: set(rule("config")) }, allow: { editOrgOverlays: true } });
  assert.deepEqual([names(both.store.sets().org), names(both.store.sets().personal), both.store.whyNot("org")], ["config", "mine", "config"]);
});

test("a store that fails, is late or gives what can't be read: nothing is saved over it", async () => {
  const none = await open({ host: { load: async () => { throw new Error("offline"); }, save: async () => 1 } });
  assert.match(none.said.join(), /stores\.overlays\.load\(\) failed: offline/);
  assert.deepEqual([none.store.sets(), none.store.whyNot("personal")], [{ org: null, personal: null }, "not-loaded"]);

  let saves = 0;
  const newer = await open({ host: { load: async () => ({ personal: { set: { version: 2, rules: [] }, version: 1 } }), save: async () => saves++ } });
  await assert.rejects(newer.store.save("personal", set(rule("a")), null), { code: "not-allowed" });
  assert.equal(saves, 0);

  let answer;
  const late = await open({ host: { load: () => new Promise((resolve) => (answer = resolve)), save: async () => 1 }, deadlines: { answer: 5 } });
  assert.equal(late.store.whyNot("personal"), "not-loaded");
  answer({ personal: { set: set(rule("a")) } });
  await tick();
  assert.deepEqual([names(late.store.sets().personal), late.store.whyNot("personal")], ["a", ""]);
  await assert.rejects(late.store.save("personal", set(), null), { code: "late" });
});

test("a host whose database gives the members back in another order: that is no change", async () => {
  const { mergeSets } = await import("../src/overlay-rules/merge.js");
  const turned = (value) =>
    Array.isArray(value) ? value.map(turned) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([key, held]) => [key, turned(held)])) : value;
  const opened = { version: 1, rules: [{ id: "a", name: "A", match: { modalities: ["CT"], views: ["stack"] }, corners: { tl: [[{ tag: "KVP", after: " kV" }]], br: [] } }] };
  const edited = structuredClone(opened);
  edited.rules[0].name = "B";
  const { set, conflicts } = mergeSets(opened, edited, turned(opened));
  assert.deepEqual(conflicts, []);
  assert.equal(set.rules[0].name, "B");
  // The order of lines and values does count.
  const other = structuredClone(opened);
  other.rules[0].match.modalities = ["MR"];
  assert.deepEqual(mergeSets(opened, edited, other).conflicts, ["a"]);
});

test("a host that never answers doesn't keep who asks for the rules again waiting", async () => {
  const { store, said } = await open({ host: { load: () => new Promise(() => {}), save: async () => 1 }, deadlines: { answer: 20 } });
  await store.reload();
  assert.equal(store.whyNot("personal"), "not-loaded");
  assert.match(said.join(), /did not answer/);
});
