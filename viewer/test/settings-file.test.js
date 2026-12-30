"use strict";
// The reader's settings as a file (src/viewer/settings-file.js, src/config/settings.js): what is in it, and what is taken of one.
const test = require("node:test");
const assert = require("node:assert/strict");
const F = require("../src/viewer/settings-file.js");
const Rules = require("../src/viewer/hanging-protocol.js");
globalThis.DVHangingFiles = require("../src/viewer/hanging-files.js");
globalThis.DVHangingProtocols = require("../src/viewer/hanging-protocol-client.js");
const { createStore } = globalThis.DVHangingProtocols;

const memory = (entries = {}) => {
  const kept = new Map(Object.entries(entries));
  return { kept, getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, String(value)) };
};
const P = (name, more = {}) => ({ name, layout: "1x1", match: { modalities: ["CT"] }, panes: [{ study: "current", descriptions: ["CHEST"] }], ...more });

async function computer(settings = {}) {
  const { takeSettings, putSettings } = await import("../src/config/settings.js");
  const { protocolChecks } = await import("../src/hanging/checks.js");
  const storage = memory(settings);
  const store = createStore({ storage: memory() });
  const use = () => {
    globalThis.DV.viewerConfig = {
      settings: async () => takeSettings(storage),
      putSettings: (given) => putSettings(storage, given),
      protocolErrors: (protocol) => protocolChecks(Rules).validate(protocol).errors,
    };
  };
  return {
    storage,
    store,
    make: () => (use(), F.make(store)),
    take: (file) => (use(), F.take(file, store)),
  };
}

test("from one computer to another: the settings and the protocols in their order, not the reader's name", async () => {
  const one = await computer({
    "dv-viewer-sidebar-tab": "findings",
    "dv-identity-name": "Dr. Made Up",
    "dv-viewer-segments": JSON.stringify({ mode: "outline", width: 3, opacity: 0.5 }),
    "dv-saved-states": "a patient's",
    "dv-viewer-screen": JSON.stringify({ sidebarWidth: 300 }),
  });
  await one.store.save(P("Second"));
  await one.store.save(P("First", { match: { modalities: ["MR"] } }));
  const file = await one.make();
  assert.deepEqual(file.settings, { sidebarTab: "findings", segmentLook: { mode: "outline", width: 3, opacity: 0.5 } });
  assert.equal(JSON.stringify(file).includes("Made Up"), false);
  assert.equal(JSON.stringify(file).includes("patient"), false);
  assert.deepEqual(Object.keys(file.protocols[0]).filter((key) => ["id", "version", "scope", "order"].includes(key)), []);

  const other = await computer({ "dv-identity-name": "Dr. Other" });
  const done = await other.take(JSON.stringify(file));
  assert.deepEqual(done.settings, ["sidebarTab", "segmentLook"]);
  assert.deepEqual(done.skipped, []);
  assert.deepEqual(other.store.list().map((p) => p.name), ["First", "Second"]);
  assert.deepEqual((await other.make()), file);
  assert.equal(other.storage.kept.get("dv-identity-name"), "Dr. Other");

  assert.deepEqual((await other.take(file)).protocols, [], "again: nothing twice");
  assert.equal(other.store.list().length, 2);
});

test("a protocol of the same name with other rules is added beside the reader's, once", async () => {
  const one = await computer();
  await one.store.save(P("Chest", { match: { modalities: ["MR"] } }));
  const file = { type: "dcmnorm-viewer-settings", version: 1, settings: {}, protocols: [P("Chest")] };
  assert.deepEqual((await one.take(file)).protocols.map((p) => p.name), ["Chest (2)"]);
  assert.deepEqual((await one.take(file)).protocols, []);
  assert.deepEqual(one.store.list().map((p) => p.name).sort(), ["Chest", "Chest (2)"]);
});

test("what can't be used is said, the rest is used", async () => {
  const one = await computer({ "dv-viewer-segment-tool": JSON.stringify({ size: 0.2, ball: true }) });
  const file = {
    type: "dcmnorm-viewer-settings",
    version: 1,
    settings: { readerName: "Dr. Else", sidebarTab: 5, brush: { size: 7, spread: 0.3 }, constructor: 1 },
    protocols: [P("Good"), null, P("Bad", { panes: [{ study: "current", colour: "red" }] }), P("No panes", { panes: [] })],
  };
  const done = await one.take(file);
  assert.deepEqual(done.settings, ["brush"]);
  assert.deepEqual(JSON.parse(one.storage.kept.get("dv-viewer-segment-tool")), { size: 0.2, ball: true, spread: 0.3 });
  assert.equal(one.storage.kept.has("dv-identity-name"), false);
  assert.deepEqual(done.protocols.map((p) => p.name), ["Good"]);
  assert.equal(done.skipped.length, 7);
  assert.match(done.skipped.join("\n"), /The setting brush\.size can't be used/);
  assert.match(done.skipped.join("\n"), /The protocol Bad can't be used: .*colour is not known/);
});

test("the protocols keep the file's order at a host that puts new ones last; the same file twice at once adds them once", async () => {
  const one = await computer();
  let list = [];
  const { store } = one;
  Object.assign(store, {
    list: () => list,
    save: async (p) => {
      const saved = { ...p, id: `h${list.length}`, scope: "personal" };
      await new Promise((resolve) => setTimeout(resolve, 2));
      list = [...list, saved];
      return saved;
    },
    reorder: async (scope, ids) => (list = ids.map((id) => list.find((p) => p.id === id))),
  });
  await store.save(P("Mine", { match: { modalities: ["US"] } }));
  const strange = P("Strange", { panes: [{ study: "current", display: { orient: [{ toString: null }, "A"] } }] });
  const file = (...names) => ({ type: "dcmnorm-viewer-settings", version: 1, settings: {}, protocols: [P(names[0]), P(names[1], { match: { modalities: ["MR"] } }), strange] });
  const [first, second] = await Promise.all([one.take(file("First", "Second")), one.take(file("Other", "Names"))]);
  assert.deepEqual(list.map((p) => p.name), ["First", "Second", "Mine"]);
  assert.deepEqual([first.protocols.length, second.protocols.length, first.skipped.length], [2, 0, 1]);
  // No list, no file.
  store.refresh = async () => { throw new Error("offline"); };
  await assert.rejects(one.make(), /offline/);
});

test("another file changes nothing", async () => {
  const one = await computer({ "dv-viewer-sidebar-tab": "series" });
  for (const wrong of ["", "{", "[]", "null", {}, { type: "other", version: 1 }, { type: "dcmnorm-viewer-settings" }]) {
    await assert.rejects(one.take(wrong), { code: "not-settings" });
  }
  await assert.rejects(one.take({ type: "dcmnorm-viewer-settings", version: 2, settings: { sidebarTab: "report" } }), { code: "newer-settings" });
  assert.equal(one.storage.kept.get("dv-viewer-sidebar-tab"), "series");
});

test("a sidebar's width that can't be is not taken, and none is in the file", async () => {
  const { SETTINGS, takeSettings } = await import("../src/config/settings.js");
  const { read, key } = SETTINGS.screen;
  assert.deepEqual(read({ sidebarWidth: 300 }), { sidebarWidth: 300 });
  for (const sidebarWidth of [20, 5000, "300", null]) assert.equal(read({ sidebarWidth }), null, String(sidebarWidth));
  assert.deepEqual(takeSettings(memory({ [key]: JSON.stringify({ sidebarWidth: 300 }) })), {}); // it suits these screens alone
});
