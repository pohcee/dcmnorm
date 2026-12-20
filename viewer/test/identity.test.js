"use strict";
// The identity plugin (src/viewer/identity.js): the local name in localStorage, and ensure() with its modal.
const test = require("node:test");
const assert = require("node:assert/strict");
const DVIdentity = require("../src/viewer/identity.js");

const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};

// A document with just the identity modal's elements; `act(els)` runs when the modal is shown.
function fakeDoc(act) {
  const els = {};
  const make = (id) => {
    const handlers = {};
    return (els[id] = {
      id,
      value: "",
      style: {},
      focus() {},
      addEventListener: (t, f) => (handlers[t] = f),
      removeEventListener: (t) => delete handlers[t],
      fire: (t, ev) => handlers[t] && handlers[t](ev || {}),
    });
  };
  ["dv-identity-modal", "dv-identity-name", "dv-identity-note", "dv-identity-save", "dv-identity-cancel"].forEach(make);
  const modal = els["dv-identity-modal"];
  Object.defineProperty(modal.style, "display", { get: () => modal._d, set: (v) => { modal._d = v; if (v === "block") Promise.resolve().then(() => act(els)); } });
  return { getElementById: (id) => els[id] || null, els };
}

test("local identity: null, then the trimmed name; clear forgets it", () => {
  const storage = memStorage();
  const id = DVIdentity.local(storage);
  assert.equal(id.current(), null);
  id.set("  Ana  ");
  assert.deepEqual(id.current(), { name: "Ana" });
  assert.equal(storage.m.get("dv-identity-name"), "Ana");
  id.set("   ");
  assert.deepEqual(id.current(), { name: "Ana" }, "a blank name is ignored");
  id.clear();
  assert.equal(id.current(), null);
});

test("ensure: the modal's Save resolves the name and key, and remembers it", async () => {
  const doc = fakeDoc((els) => {
    els["dv-identity-name"].value = "  Ana ";
    els["dv-identity-save"].fire("click");
  });
  const local = DVIdentity.local(memStorage());
  const who = await DVIdentity.ensure(local, { doc });
  assert.deepEqual(who, { name: "Ana", key: "ana" });
  assert.equal(doc.els["dv-identity-modal"].style.display, "none");
  assert.deepEqual(local.current(), { name: "Ana" });
  const again = await DVIdentity.ensure(local, { doc: fakeDoc(() => assert.fail("no modal")) });
  assert.equal(again.key, "ana");
});

test("ensure: an empty name does not save; the name is cut to 64 characters", async () => {
  const doc = fakeDoc((els) => {
    els["dv-identity-save"].fire("click");
    els["dv-identity-name"].value = "x".repeat(80);
    els["dv-identity-save"].fire("click");
  });
  const who = await DVIdentity.ensure(DVIdentity.local(memStorage()), { doc });
  assert.equal(who.name.length, 64);
});

test("ensure: Cancel rejects with AbortError", async () => {
  const doc = fakeDoc((els) => els["dv-identity-cancel"].fire("click"));
  await assert.rejects(DVIdentity.ensure(DVIdentity.local(memStorage()), { doc }), (e) => e.name === "AbortError");
});

test("ensure: a host identity gives its id as the key without the modal", async () => {
  const doc = fakeDoc(() => assert.fail("no modal"));
  const who = await DVIdentity.ensure({ current: () => ({ name: "X", id: "U-1" }) }, { doc });
  assert.deepEqual(who, { name: "X", id: "U-1", key: "u-1" });
  const asyncWho = await DVIdentity.ensure({ current: async () => ({ name: "Y" }) }, { doc });
  assert.equal(asyncWho.key, "y");
});

test("ensure: Escape on the modal (no Bootstrap) cancels and detaches", async () => {
  const doc = fakeDoc((els) => els["dv-identity-modal"].fire("keydown", { key: "Escape" }));
  doc.els["dv-identity-modal"].addEventListener = (t, f) => (doc.els["dv-identity-modal"]._h = { ...(doc.els["dv-identity-modal"]._h || {}), [t]: f });
  doc.els["dv-identity-modal"].removeEventListener = (t) => delete doc.els["dv-identity-modal"]._h[t];
  doc.els["dv-identity-modal"].fire = (t, ev) => doc.els["dv-identity-modal"]._h[t] && doc.els["dv-identity-modal"]._h[t](ev);
  await assert.rejects(DVIdentity.ensure(DVIdentity.local(memStorage()), { doc }), (e) => e.name === "AbortError");
  assert.equal(doc.els["dv-identity-modal"]._h.keydown, undefined, "listener removed");
  assert.equal(doc.els["dv-identity-save"].fire("click"), undefined);
});

test("ensure: Enter during IME composition does not save; a plain Enter does", async () => {
  const doc = fakeDoc((els) => {
    els["dv-identity-name"].value = "Ana";
    els["dv-identity-name"].fire("keydown", { key: "Enter", isComposing: true });
    els["dv-identity-name"].fire("keydown", { key: "Enter" });
  });
  assert.equal((await DVIdentity.ensure(DVIdentity.local(memStorage()), { doc })).key, "ana");
});

test("local identity over a storage getter: looked up on use; a getter that throws (blocked storage) is no storage", () => {
  const storage = memStorage();
  let blocked = true;
  const id = DVIdentity.local(() => {
    if (blocked) throw Object.assign(new Error("The operation is insecure."), { name: "SecurityError" });
    return storage;
  });
  assert.equal(id.current(), null);
  assert.doesNotThrow(() => id.set("Ana"));
  assert.doesNotThrow(() => id.clear());
  blocked = false;
  id.set("Bo");
  assert.deepEqual(id.current(), { name: "Bo" });
});

test("ensure: an identity that can say why it has no name says it in the dialog, and only then", async () => {
  const give = (els) => {
    els["dv-identity-name"].value = "Ana";
    els["dv-identity-save"].fire("click");
  };
  const doc = fakeDoc(give);
  await DVIdentity.ensure({ current: () => null, note: () => "Nobody is signed in" }, { doc });
  assert.equal(doc.els["dv-identity-note"].textContent, "Nobody is signed in");
  assert.equal(doc.els["dv-identity-note"].hidden, false);
  await DVIdentity.ensure({ current: () => null }, { doc });
  assert.equal(doc.els["dv-identity-note"].textContent, "");
  assert.equal(doc.els["dv-identity-note"].hidden, true);
});

test("dismiss: the open dialog ends as a cancelled one; without one it does nothing", async () => {
  const doc = fakeDoc(() => DVIdentity.dismiss());
  await assert.rejects(DVIdentity.ensure(DVIdentity.local(memStorage()), { doc }), (e) => e.name === "AbortError");
  assert.equal(doc.els["dv-identity-modal"].style.display, "none");
  DVIdentity.dismiss();
});
