const test = require("node:test");
const assert = require("node:assert/strict");

const protocol = (name) => ({ type: "dcmnorm-reading-protocol", version: 1, id: "p", name, steps: [{ id: "a", title: "A", hang: { layout: "1x1", panes: [{ study: "current" }] } }] });
const memory = (held = new Map()) => ({ held, getItem: (key) => held.get(key) ?? null, setItem: (key, value) => void held.set(key, value) });
const make = async (given) => (await import("../src/reading/store.js")).createReadingStore({ validate: (await import("../src/reading/index.js")).validate, warn: () => {}, ...given });

test("in the browser: kept, changed, removed, and there again for the next study", async () => {
  const storage = memory();
  const store = await make({ storage });
  let told = 0;
  store.on(() => { told += 1; });
  const made = await store.create(protocol("One"));
  const next = await store.update(made.id, protocol("Two"), made.version);
  assert.equal(next.version, 2);
  await assert.rejects(store.update(made.id, protocol("Three"), made.version), { status: 409 });
  const other = await make({ storage });
  await other.load();
  assert.deepEqual(other.list().map((one) => one.protocol.name), ["Two"]);
  await other.remove(made.id);
  await store.load();
  assert.deepEqual(store.list(), []);
  assert.ok(told >= 3);
});

test("with persistence none nothing is written", async () => {
  const storage = memory();
  const store = await make({ storage, keep: "page" });
  const made = await store.create(protocol("One"));
  assert.equal(storage.held.size, 0);
  assert.equal(store.list().length, 1);
  await store.remove(made.id);
});

test("of the host's list what is no reading protocol is left out, and its changes are followed", async () => {
  let list = [{ id: "1", version: 7, protocol: protocol("One") }, { id: "2", protocol: { type: "x" } }, null];
  let changed;
  const store = await make({ host: { list: async () => list, create: async () => undefined, update: async () => {}, remove: async () => {}, onChange: (fn) => ((changed = fn), () => { changed = null; }) } });
  await store.load();
  assert.deepEqual(store.list().map(({ id, version }) => [id, version]), [["1", 7]]);
  list = [...list, { id: "3", protocol: protocol("Three") }];
  changed();
  await new Promise((done) => setTimeout(done, 5));
  assert.equal(store.list().length, 2);
  list = [{ id: "4", protocol: protocol("Four") }, ...list];
  assert.equal((await store.create(protocol("Four"))).id, "4", "without an answer its list says what was made");
  store.close();
  assert.equal(changed, null);
});
