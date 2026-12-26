"use strict";
// "protocols-changed" (src/viewer/protocol-changes.js) over the viewer's own store and a host's (src/config/stores.js): who made
// a change, and that one is told once.
const test = require("node:test");
const assert = require("node:assert/strict");
const { watch } = require("../src/viewer/protocol-changes.js");
const { createStore, cleanList, LOCAL_CACHE_KEY } = require("../src/viewer/hanging-protocol-client.js");

const P = (id, more = {}) => ({ id, name: id, scope: "personal", version: 1, layout: "1x1", panes: [{ study: "current" }], ...more });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const brief = ({ source, protocols, added, updated, removed, reordered }) => ({ source, now: protocols.map((p) => p.id), added, updated, removed, reordered });
const NONE = { added: [], updated: [], removed: [], reordered: false };

// A bridge that keeps the protocols for several applications, and tells each of them of every change, its own too.
function bridge(given = []) {
  const listeners = new Set();
  const all = { list: given, lists: 0, tell: () => [...listeners].forEach((listener) => listener()) };
  const set = (next) => {
    all.list = next;
    all.tell();
  };
  const store = {
    async list() {
      all.lists += 1;
      return structuredClone(all.list);
    },
    async create(p) {
      const made = { ...p, id: `n${all.list.length}`, version: 1 };
      set([made, ...all.list]);
      return structuredClone(made);
    },
    async update(id, p) {
      const next = { ...p, id, version: p.version + 1 };
      set(all.list.map((held) => (held.id === id ? next : held)));
      return structuredClone(next);
    },
    async remove(id) { set(all.list.filter((held) => held.id !== id)); },
    async reorder(scope, ids) { set(ids.map((id) => all.list.find((held) => held.id === id))); },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { all, set, store, listeners };
}
async function consumer(at, warnings = []) {
  const { adaptStores } = await import("../src/config/stores.js");
  const made = adaptStores({ protocols: at.store }, { warn: (text) => warnings.push(text), clean: cleanList, builtinIds: [], allowed: () => true, deadlines: { open: 50, answer: 100 } });
  const events = [];
  const watched = watch(made.plugins.protocolStore, (change) => events.push(brief(change)));
  await watched.store.load();
  return { ...watched, events, end: () => { watched.close(); made.close(); } };
}

test("two applications on one bridge: each has the other's changes, and hears whose they are, once", async () => {
  const at = bridge([P("a"), P("b")]);
  const one = await consumer(at);
  const two = await consumer(at);
  assert.deepEqual([one.events, two.events], [[], []], "what there is at the start is no change");
  const steps = [
    [() => one.store.save(P("x", { name: "New" })), { ...NONE, now: ["n2", "a", "b"], added: ["n2"] }],
    [() => one.store.update("a", { name: "Another" }), { ...NONE, now: ["n2", "a", "b"], updated: ["a"] }],
    [() => one.store.reorder("personal", ["b", "a", "n2"]), { ...NONE, now: ["b", "a", "n2"], reordered: true }],
    [() => one.store.remove("a"), { ...NONE, now: ["b", "n2"], removed: ["a"] }],
  ];
  for (const [change, told] of steps) {
    one.events.length = two.events.length = 0;
    await change();
    await tick(5);
    assert.deepEqual(one.events, [{ ...told, source: "viewer" }]);
    assert.deepEqual(two.events, [{ ...told, source: "store" }]);
    assert.deepEqual(two.store.list(), one.store.list());
  }
  // Told again with nothing new: nobody hears anything.
  one.events.length = two.events.length = 0;
  at.all.tell();
  await tick(5);
  assert.deepEqual([one.events, two.events], [[], []]);
  one.end();
  assert.equal(at.listeners.size, 1, "a session that has closed listens no more");
  two.end();
});

test("a burst of changes reads the list again at most twice, and ends with the latest", async () => {
  const at = bridge([P("a")]);
  const one = await consumer(at);
  const before = at.all.lists;
  for (let i = 0; i < 50; i += 1) at.set([P("a", { version: i + 2 })]);
  await tick(5);
  assert.ok(at.all.lists - before <= 2, `${at.all.lists - before} reads`);
  assert.equal(one.store.list()[0].version, 51);
  one.end();
});

test("someone else's change while one is made here is told apart from it", async () => {
  const at = bridge([P("a"), P("b")]);
  const one = await consumer(at);
  const update = at.store.update;
  at.store.update = async (...args) => {
    at.set(at.all.list.filter((p) => p.id !== "b"));
    await tick(5);
    return update(...args);
  };
  await one.store.update("a", { name: "Mine" });
  await tick(5);
  assert.deepEqual(one.events, [
    { ...NONE, source: "viewer", now: ["a"], updated: ["a"] }, { ...NONE, source: "store", now: ["a"], removed: ["b"] },
  ]);
  one.end();
});

test("a list that fails or hangs after a change keeps the old one, and the next change is still followed", async () => {
  const at = bridge([P("a")]);
  const warnings = [];
  const one = await consumer(at, warnings);
  const { list } = at.store;
  at.store.list = () => Promise.reject(new Error("down"));
  at.set([P("b")]);
  await tick(5);
  assert.deepEqual(one.store.list().map((p) => p.id), ["a"]);
  at.store.list = () => new Promise(() => {});
  at.set([P("c")]);
  await tick(150);
  assert.equal(warnings.length, 2);
  at.store.list = list;
  at.set([P("d")]);
  await tick(5);
  assert.deepEqual(one.events, [{ ...NONE, source: "store", now: ["d"], added: ["d"], removed: ["a"] }]);
  one.end();
});

test("a new protocol that the bridge puts last is told once, where it is", async () => {
  const at = bridge([P("a")]);
  at.store.create = async (p) => {
    const made = { ...p, id: "z", version: 1 };
    at.set([...at.all.list, made]);
    return made;
  };
  const one = await consumer(at);
  await one.store.save(P("z"));
  await tick(10);
  assert.deepEqual(one.events, [{ ...NONE, source: "viewer", now: ["a", "z"], added: ["z"] }]);
  one.end();
});

test("an answer that comes after a newer list doesn't undo it", async () => {
  const at = bridge([P("a"), P("b")]);
  const store = { ...at.store };
  // The bridge answers late: meanwhile another application has added one and changed the same protocol again.
  store.update = async (id, p) => {
    const answer = await at.store.update(id, p);
    at.set([P("new"), ...at.all.list.map((held) => (held.id === id ? { ...held, name: "theirs", version: held.version + 1 } : held))]);
    await tick(10);
    return answer;
  };
  store.reorder = async (scope, ids) => {
    await at.store.reorder(scope, ids);
    const answer = structuredClone(at.all.list);
    at.set([...at.all.list, P("late")]);
    await tick(10);
    return answer;
  };
  for (const isTold of [true, false]) {
    at.set([P("a"), P("b")]);
    const one = await consumer({ store: isTold ? store : { ...store, onChange: undefined } });
    const list = () => one.store.list().map((p) => `${p.id} ${p.name}`);
    const changing = one.store.update("a", { name: "mine" });
    if (!isTold) await tick(2).then(() => one.store.refresh());
    await changing;
    await tick(5);
    assert.deepEqual(list(), ["new new", "a theirs", "b b"]);
    const ordering = one.store.reorder("personal", ["b", "a", "new"]);
    if (!isTold) await tick(2).then(() => one.store.refresh());
    await ordering;
    await tick(5);
    assert.deepEqual(list(), ["b b", "a theirs", "new new", "late late"]);
    one.end();
  }
});

test("a protocol that is made here before the list has come is told, and the list isn't", async () => {
  const at = bridge([P("a")]);
  const { adaptStores } = await import("../src/config/stores.js");
  const made = adaptStores({ protocols: at.store }, { warn() {}, clean: cleanList, builtinIds: [], allowed: () => true });
  const events = [];
  const watched = watch(made.plugins.protocolStore, (change) => events.push(brief(change)));
  await watched.store.save(P("x", { name: "First" }));
  await watched.store.load();
  assert.deepEqual(events, [{ ...NONE, source: "viewer", now: ["n1", "a"], added: ["n1"] }]);
  watched.close();
  made.close();
});

test("refresh says when the list could not be read; load goes on without it", async () => {
  const at = bridge([P("a")]);
  const one = await consumer(at);
  at.store.list = async () => { throw Object.assign(new Error("offline"), { status: 503 }); };
  await assert.rejects(one.store.refresh(), { message: "offline", status: 503 });
  at.store.list = () => new Promise(() => {});
  await assert.rejects(one.store.refresh(), { status: 0 });
  assert.deepEqual((await one.store.load()).map((p) => p.id), ["a"]);
  one.end();
});

test("a change that failed is not told", async () => {
  const at = bridge([P("a")]);
  const one = await consumer(at);
  at.store.remove = () => Promise.reject(Object.assign(new Error("no"), { status: 403 }));
  await assert.rejects(one.store.remove("a"), { status: 403 });
  assert.deepEqual(one.events, []);
  one.end();
});

test("the browser's own store: refresh and another window's change", async () => {
  const held = { [LOCAL_CACHE_KEY]: JSON.stringify([P("a")]) };
  globalThis.localStorage = { getItem: (key) => held[key] ?? null, setItem: (key, value) => { held[key] = value; } };
  globalThis.window = new EventTarget();
  try {
    const own = createStore({});
    const events = [];
    const { store } = watch(own, (change) => events.push(brief(change)));
    await store.load();
    held[LOCAL_CACHE_KEY] = JSON.stringify([P("a"), P("b")]);
    globalThis.window.dispatchEvent(Object.assign(new Event("storage"), { key: LOCAL_CACHE_KEY }));
    assert.deepEqual(events, [{ ...NONE, source: "store", now: ["a", "b"], added: ["b"] }]);
    await store.remove("a"); // nothing that the other window wrote is lost
    assert.deepEqual(JSON.parse(held[LOCAL_CACHE_KEY]).map((p) => p.id), ["b"]);
    held[LOCAL_CACHE_KEY] = "[]";
    assert.deepEqual(await store.refresh(), []);
    assert.deepEqual(events.map((e) => e.source), ["store", "viewer", "store"]);
    own.close();
  } finally {
    delete globalThis.window;
    delete globalThis.localStorage;
  }
});
