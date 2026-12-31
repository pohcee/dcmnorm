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
  return { kept, getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, String(value)), removeItem: (key) => void kept.delete(key) };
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
  assert.deepEqual(file.settings, { sidebarTab: "findings", segmentLook: { mode: "outline", width: 3, opacity: 0.5 }, screen: { sidebarHidden: false } });
  assert.equal(JSON.stringify(file).includes("Made Up"), false);
  assert.equal(JSON.stringify(file).includes("patient"), false);
  assert.deepEqual(Object.keys(file.protocols[0]).filter((key) => ["id", "version", "scope", "order"].includes(key)), []);

  const other = await computer({ "dv-identity-name": "Dr. Other" });
  const done = await other.take(JSON.stringify(file));
  assert.deepEqual(done.settings, ["sidebarTab", "segmentLook", "screen"]);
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

test("a file with very many protocols: the first 200, in time, and it is said", async () => {
  const one = await computer();
  const protocols = Array.from({ length: 5000 }, (_, i) => P("Same name", { match: { modalities: ["CT"], descriptions: [`w${i}`] } }));
  const started = performance.now();
  const taken = await one.take({ type: "dcmnorm-viewer-settings", version: 1, settings: {}, protocols });
  assert.equal(taken.protocols.length, 200);
  assert.deepEqual(taken.skipped, ["Only the first 200 hanging protocols of the file are used."]);
  assert.ok(performance.now() - started < 10000, `${performance.now() - started} ms`);
});

test("what of the text on the images changed is said, and what is wrong with it", async () => {
  const one = await computer();
  const file = { type: "dcmnorm-viewer-settings", version: 1, settings: { overlays: {} } };
  const { putSettings } = await import("../src/config/settings.js");
  const taking = one.take(file);
  globalThis.DV.viewerConfig.putSettings = async () => ({ used: ["overlays"], unused: [], rules: { problems: ["rule \"x\" is wrong"], changed: 2, isOff: true } });
  const taken = await taking;
  assert.deepEqual(taken.skipped, ['Text on the images: rule "x" is wrong']);
  assert.equal(F.said(taken), "Your settings were imported. 2 rules for the text on the images were added or changed. The viewer's own text on the images is switched off by this file. Text on the images: rule \"x\" is wrong");
  assert.ok(F.said({ ...taken, skipped: Array.from({ length: 30 }, (_, i) => `n${i}`) }).endsWith("n19 And 10 more."));
  // A value that says something else when it is read again is kept as it was checked.
  let reads = 0;
  const storage = memory();
  putSettings(storage, { segmentLook: { get width() { return (reads += 1) === 1 ? 2 : 1e9; } } });
  assert.equal(storage.kept.get("dv-viewer-segments"), '{"width":2}');
});

test("a sidebar's width that can't be is not taken", async () => {
  const { SETTINGS } = await import("../src/config/settings.js");
  const { read } = SETTINGS.screen;
  assert.deepEqual(read({ sidebarWidth: 300 }), { sidebarWidth: 300 });
  for (const sidebarWidth of [20, 5000, "300", null]) assert.equal(read({ sidebarWidth }), null, String(sidebarWidth));
  assert.deepEqual(read({ sidebarHidden: true }), { sidebarHidden: true });
  assert.equal(read({ sidebarHidden: "yes" }), null);
});

test("whether the sidebar is hidden goes along, its width doesn't", async () => {
  const key = "dv-viewer-screen";
  const kept = (value) => (value ? { [key]: JSON.stringify(value) } : {});
  const file = (screen) => ({ type: "dcmnorm-viewer-settings", version: 1, settings: screen === undefined ? {} : { screen }, protocols: [] });
  const [hidden, shown] = [{ sidebarHidden: true }, { sidebarHidden: false }];
  for (const [there, inFile] of [[null, shown], [{ sidebarWidth: 300 }, shown], [{ sidebarWidth: 300, sidebarHidden: true }, hidden]]) {
    assert.deepEqual((await (await computer(kept(there))).make()).settings, { screen: inFile });
  }
  for (const [there, given, now, skipped] of [
    [null, hidden, hidden, []],
    [{ sidebarWidth: 300 }, hidden, { sidebarWidth: 300, sidebarHidden: true }, []],
    [{ sidebarWidth: 300, sidebarHidden: true }, shown, { sidebarWidth: 300 }, []], // kept as the viewer keeps it: nothing for one that is there
    [hidden, shown, null, []],
    [null, shown, null, []],
    [hidden, undefined, hidden, []], // of an earlier version
    [hidden, {}, hidden, ["screen"]],
    [hidden, { sidebarHidden: "no" }, hidden, ["screen"]],
    [{ sidebarWidth: 300 }, { sidebarWidth: 500, sidebarHidden: true }, { sidebarWidth: 300, sidebarHidden: true }, ["screen.sidebarWidth"]],
  ]) {
    const one = await computer(kept(there));
    const done = await one.take(file(given));
    const what = JSON.stringify([there, given]);
    assert.deepEqual(JSON.parse(one.storage.kept.get(key) ?? "null"), now, what);
    assert.deepEqual(done.skipped, skipped.map((name) => `The setting ${name} can't be used.`), what);
  }
});

test("a store that doesn't take a member gets the same protocol once, however often the file is read", async () => {
  const one = await computer();
  const file = { type: "dcmnorm-viewer-settings", version: 1, settings: {}, protocols: [P("Keeps", { emptyPanes: "keep" })] };
  const had = one.store.accepts;
  for (const accepts of [[], ["emptyPanes"]]) {
    Object.defineProperty(one.store, "accepts", { value: accepts, configurable: true });
    const counts = [];
    for (let i = 0; i < 2; i++) counts.push((await one.take(structuredClone(file))).protocols.length);
    assert.deepEqual(counts, [1, 0], accepts.join());
  }
  assert.ok(had === undefined || Array.isArray(had));
});

test("which priors a protocol counts goes along, and its other newer member; a store that doesn't take them gets the rest, once, and it is said", async () => {
  const priors = { bodyPart: "same", laterality: "any", modality: "any", unknown: "hide", maxYears: 2.5 };
  const one = await computer();
  await one.store.save(P("Mine", { emptyPanes: "keep", priors }));
  const file = JSON.stringify(await one.make());
  const other = await computer();
  assert.deepEqual((await other.take(file)).notes, []);
  assert.deepEqual(other.store.list().map((p) => [p.emptyPanes, p.priors]), [["keep", priors]]);

  const older = await computer();
  older.store.accepts = undefined;
  const { protocols, notes, skipped } = await older.take(file);
  assert.deepEqual(protocols.map((p) => ["emptyPanes" in p, "priors" in p]), [[false, false]]);
  assert.deepEqual(notes, ["Keep empty panes", "Prior studies"].map((what) => `Mine: "${what}" is left out: it can't be stored where your protocols are kept.`));
  assert.deepEqual(skipped, []);
  assert.deepEqual((await older.take(file)).protocols, [], "again: nothing twice");
});
