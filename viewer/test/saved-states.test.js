"use strict";
// The saved states of one patient in this browser (src/viewer/saved-states-client.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStore, KEY } = require("../src/viewer/saved-states-client.js");

const storage = (given = {}) => ({ held: { ...given }, getItem(key) { return this.held[key] ?? null; }, setItem(key, value) { this.held[key] = value; } });
const state = (name, studies = ["1", "2"], savedAt = "2026-12-26T00:00:00Z") => ({ version: 1, name, savedAt, studies, screens: [{ rows: 1, cols: 1, panes: [null] }] });

test("a state is listed for each of its studies and no other, the newest first", async () => {
  const at = storage();
  const store = createStore({ storage: at });
  const first = await store.save(state("a"));
  await store.save(state("b", ["2"], "2026-12-27T00:00:00Z"));
  const again = createStore({ storage: at });
  assert.deepEqual((await again.list(["2"])).map((s) => s.name), ["b", "a"]);
  assert.deepEqual((await again.list(["1"])).map((s) => s.name), ["a"]);
  assert.deepEqual(await again.list(["3"]), []);
  await again.remove(first.id);
  assert.deepEqual((await store.list(["1", "2"])).map((s) => s.name), ["b"]);
});

test("a name counts once for a study, and again for another patient's", async () => {
  const store = createStore({ storage: storage() });
  await store.save(state("a"));
  await assert.rejects(store.save(state("a", ["2", "9"])), { code: "name_taken" });
  await store.save(state("a", ["9"]));
});

test("damaged entries are left out; a full or blocked storage keeps the states for the page", async () => {
  const damaged = storage({ [KEY]: JSON.stringify([{ id: "x" }, null, { ...state("ok"), id: "y" }]) });
  assert.deepEqual((await createStore({ storage: damaged }).list(["1"])).map((s) => s.name), ["ok"]);
  assert.deepEqual(await createStore({ storage: storage({ [KEY]: "{" }) }).list(["1"]), []);
  const at = { getItem: () => null, setItem() { throw new Error("full"); } };
  assert.equal((await createStore({ storage: at }).save(state("a"))).isOnPage, true, "it is said");
  const [held] = await createStore({ storage: at }).list(["1"]); // the store of the next study that is opened
  assert.equal(held.name, "a");
  assert.equal("isOnPage" in held, false);
});

test("keep \"page\" writes nothing to the storage", async () => {
  const at = storage();
  const store = createStore({ storage: at, keep: "page" });
  await store.save(state("a"));
  assert.equal((await store.list(["1"])).length, 1);
  assert.deepEqual(at.held, {});
});
