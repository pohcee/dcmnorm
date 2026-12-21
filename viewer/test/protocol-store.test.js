// DVHangingProtocols.createStore({ keep: "page" }) (mount's persistence "none"): the protocols stored before are read, and what
// the reader saves stays in the page's memory.
const test = require("node:test");
const assert = require("node:assert/strict");
const H = require("../src/viewer/hanging-protocol-client.js");

const KEY = "dv-hanging-protocols:local";
const protocol = (name) => ({ name, scope: "personal", layout: "1x1", match: { modalities: ["CT"] }, panes: [{ study: "current", descriptions: ["CHEST"] }] });

test("keep \"page\": the stored protocols are there, and a saved one only in this page", async () => {
  const kept = new Map([[KEY, JSON.stringify([{ ...protocol("Before"), id: "p1", version: 1 }])]]);
  const storage = { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, String(v)) };
  const store = H.createStore({ storage, keep: "page" });
  assert.deepEqual((await store.load()).map((p) => p.name), ["Before"]);
  await store.save(protocol("Mine"));
  assert.deepEqual((await store.load()).map((p) => p.name).sort(), ["Before", "Mine"]);
  assert.equal(kept.get(KEY).includes("Mine"), false, "nothing written to the storage");
  assert.equal(kept.get(KEY).includes("CHEST"), true, "what was there stays");
  const another = H.createStore({ storage, keep: "page" });
  assert.deepEqual((await another.load()).map((p) => p.name).sort(), ["Before", "Mine"], "for as long as the page is there");
  const plain = H.createStore({ storage });
  await plain.save(protocol("Stored"));
  assert.equal(kept.get(KEY).includes("Stored"), true, "by default in the storage");
});
