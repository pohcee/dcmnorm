"use strict";
// The host's config and stores without a page: src/config/schema.js (what is usable of a config, and what is said of the
// rest) and src/config/stores.js (a host's store that rejects, answers late or never). What they change on the page is
// test/ui/config.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const DateFormat = require("../src/viewer/date-format.js");
const { TOOL_NAMES, TOOL_KEYS } = require("../src/viewer/measurements.js");
const { cleanList } = require("../src/viewer/hanging-protocol-client.js");

const schema = () => import("../src/config/schema.js");
const stores = () => import("../src/config/stores.js");

test("the IDs are the viewer's own names", async () => {
  const { COMMANDS, DATE_FORMATS, MEASURE_TOOLS } = await schema();
  assert.deepEqual([...DATE_FORMATS], [...DateFormat.FORMATS]);
  assert.deepEqual([...MEASURE_TOOLS].sort(), [...TOOL_NAMES].sort());
  for (const [key, tool] of Object.entries(TOOL_KEYS)) {
    assert.deepEqual(COMMANDS[`measure-${tool}`], [key.toUpperCase()]);
  }
});

test("a right config is taken whole, without a word", async () => {
  const { readConfig } = await schema();
  const given = {
    tools: { hide: ["zoom"], mouse: { left: "measure-length", middle: "pan", right: "window", wheel: "zoom" } },
    shortcuts: { "tool-pan": "Shift+Y", "tool-zoom": null },
    windowPresets: { CT: [{ name: "Bone", center: 480, width: 2500 }] },
    panels: { hide: ["documents"], open: ["findings"] },
    patientBar: ["id", "name"],
    overlay: [{ corner: "tl", fields: ["series"] }],
    dateFormat: "MM/DD/YYYY",
    theme: { primary: "#123456" },
    notice: null,
    allow: { save: false },
  };
  assert.deepEqual(readConfig(given), { config: given, problems: [] });
  assert.deepEqual(readConfig(undefined), { config: {}, problems: [] });
});

test("a config that throws or isn't one is named, the rest of it is used", async () => {
  const { readConfig } = await schema();
  const given = {
    get tools() {
      throw new Error("boom");
    },
    notice: "Hello",
    constructor: 1,
  };
  const { config, problems } = readConfig(given);
  assert.deepEqual(config, { notice: "Hello" });
  assert.match(problems.join("\n"), /config\.tools: can't be read \(boom\)/);
  assert.match(problems.join("\n"), /config\.constructor: is not known/);
  for (const wrong of [5, "x", [], () => {}]) assert.equal(readConfig(wrong).problems.length, 1);
});

test("a change merges section by section, a list replaces a list", async () => {
  const { mergeConfig } = await schema();
  const had = { tools: { hide: ["zoom"], mouse: { left: "pan" } }, shortcuts: { cancel: "Q" }, notice: "a" };
  const changed = mergeConfig(had, { tools: { hide: ["pan"], mouse: { wheel: "zoom" } }, shortcuts: { cancel: null } });
  assert.deepEqual(changed, {
    tools: { hide: ["pan"], mouse: { left: "pan", wheel: "zoom" } },
    shortcuts: { cancel: null },
    notice: "a",
  });
  assert.deepEqual(had.tools.hide, ["zoom"]);
});

test("a key is written one way", async () => {
  const { readKey, keyOfEvent } = await schema();
  for (const [text, key] of [
    ["k", "K"],
    ["shift+arrowup", "Shift+ArrowUp"],
    ["Shift+Ctrl+k", "Ctrl+Shift+K"],
    ["[", "["],
    ["+", "+"],
    ["Ctrl++", "Ctrl++"],
    ["f2", "F2"],
    ["Shift+1", null],
    ["Hyper+K", null],
    ["Tab", null],
    ["", null],
    [7, null],
  ]) {
    assert.equal(readKey(text), key, String(text));
  }
  assert.equal(keyOfEvent({ key: "K", shiftKey: true }), "Shift+K");
  assert.equal(keyOfEvent({ key: "!", shiftKey: true }), "!");
  assert.equal(keyOfEvent({ key: " " }), "Space");
  assert.equal(keyOfEvent({ key: "j", ctrlKey: true }), "Ctrl+J");
  assert.equal(keyOfEvent({ key: "Shift", shiftKey: true }), null);
});

test("two commands never share a key", async () => {
  const { bindKeys, COMMAND_IDS } = await schema();
  const plain = bindKeys();
  assert.deepEqual(plain.problems, []);
  assert.ok(COMMAND_IDS.every((id) => plain.keys[id].every((key) => plain.commands.get(key) === id)));

  const taken = bindKeys({ "tool-pan": "K" });
  assert.deepEqual(taken.keys["tool-pan"], ["P"]);
  assert.equal(taken.commands.get("K"), "key-image");
  assert.deepEqual(taken.problems, ['shortcuts["tool-pan"]: K is the key of "key-image"']);

  const swapped = bindKeys({ "tool-pan": "Z", "tool-zoom": "P" });
  assert.deepEqual(swapped.problems, []);
  assert.equal(swapped.commands.get("Z"), "tool-pan");

  const freed = bindKeys({ "key-image": null, "tool-pan": "K" });
  assert.deepEqual(freed.problems, []);
  assert.equal(freed.commands.get("P"), undefined);

  // Refusing one gives its command its own key back, which the other had been given.
  const chain = bindKeys({ "tool-pan": "K", "tool-zoom": "P" });
  assert.equal(chain.problems.length, 2);
  assert.deepEqual([chain.keys["tool-pan"], chain.keys["tool-zoom"]], [["P"], ["Z"]]);
});

// ---- the stores ----

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  const d = {};
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }));
  return d;
};
const protocol = (id, rest) => ({ id, scope: "personal", name: id, layout: "1x1", panes: [{}], version: 1, ...rest });

async function adapt(given, deps = {}) {
  const { adaptStores } = await stores();
  const said = [];
  const adapted = adaptStores(given, {
    warn: (text) => said.push(text),
    clean: cleanList,
    builtinIds: ["builtin:ct"],
    allowed: () => true,
    sinkStoresRegistrations: () => false,
    onPreferences: () => said.push("loaded"),
    localIdentity: { current: () => ({ name: "Local" }), set() {} },
    deadlines: { open: 20, answer: 30 },
    ...deps,
  });
  return { ...adapted, said };
}
const protocols = (own) => ({
  list: async () => [],
  create: async (p) => p,
  update: async () => {},
  remove: async () => {},
  reorder: async () => {},
  ...own,
});

test("protocols: what isn't one, and the built-in ones, are left out of the list", async () => {
  const list = async () => [protocol("a"), { id: "broken" }, null, protocol("builtin:ct", { scope: "builtin" })];
  const { plugins } = await adapt({ protocols: protocols({ list }) });
  assert.deepEqual((await plugins.protocolStore.load()).map((p) => p.id), ["a"]);
});

test("protocols: a late list is told, one after close() is not", async () => {
  for (const closes of [false, true]) {
    const answer = deferred();
    const { plugins, said, close } = await adapt({ protocols: protocols({ list: () => answer.promise }) });
    const told = [];
    plugins.protocolStore.on((list) => told.push(list.length));
    assert.deepEqual(await plugins.protocolStore.load(), []);
    assert.match(said.join("\n"), /has not answered yet/);
    if (closes) close();
    answer.resolve([protocol("a")]);
    await tick();
    assert.deepEqual(told, closes ? [] : [1]);
    assert.equal(plugins.protocolStore.list().length, closes ? 0 : 1);
  }
});

test("protocols: a list that was asked for before a change doesn't undo it", async () => {
  const answers = [[protocol("a")]];
  const slow = deferred();
  const { plugins } = await adapt({
    protocols: protocols({ list: () => (answers.length ? answers.pop() : slow.promise) }),
  });
  const store = plugins.protocolStore;
  await store.load();
  const again = store.refresh();
  await store.remove("a");
  slow.resolve([protocol("a")]);
  await again;
  assert.deepEqual(store.list(), []);
});

test("protocols: a change has the whole protocol and its version; a refusal keeps what the dialog says", async () => {
  const calls = [];
  const stale = Object.assign(new Error("changed"), { status: 409, code: "stale" });
  const { plugins } = await adapt({
    protocols: protocols({
      list: async () => [protocol("a", { version: 4 })],
      update: async (...call) => {
        calls.push(call);
        if (call[1].name === "no") throw stale;
      },
      remove: () => new Promise(() => {}),
    }),
  });
  const store = plugins.protocolStore;
  await store.load();
  await store.update("a", { version: 4, name: "b" });
  assert.deepEqual(calls, [["a", protocol("a", { version: 4, name: "b" }), 4]]);
  await assert.rejects(store.update("a", { name: "no" }), { status: 409, code: "stale" });
  await assert.rejects(store.remove("a"), { status: 0 });
  assert.equal(store.list().length, 1);
});

test("protocols: a new order is the host's answer, or its list read again", async () => {
  let list = [protocol("a"), protocol("b", { version: 1 })];
  let answer;
  const { plugins } = await adapt({
    protocols: protocols({
      list: async () => list,
      reorder: async (scope, ids) => {
        list = ids.map((id, i) => ({ ...list.find((p) => p.id === id), order: i }));
        return answer;
      },
    }),
  });
  const store = plugins.protocolStore;
  await store.load();
  const order = async (ids) => (await store.reorder("personal", ids)).map((p) => [p.id, p.order]);
  assert.deepEqual(await order(["b", "a"]), [["b", 0], ["a", 1]]);
  answer = [protocol("a", { order: 5 })];
  assert.deepEqual(await order(["a", "b"]), [["a", 5]]);
});

test("registrations: every answer is a status, whatever the host's store does", async () => {
  const other = { id: "r1", version: 2 };
  const host = {
    list: async () => "no list",
    put: async () => {
      throw Object.assign(new Error("changed"), { registration: other });
    },
    remove: () => new Promise(() => {}),
    storeToStudy: async () => false,
  };
  const { plugins } = await adapt({ registrations: host });
  const store = plugins.registrationStore;
  assert.equal((await store.list(["1"])).status, 500);
  assert.deepEqual(await store.save({}), { status: 409, body: { registration: other } });
  assert.equal((await store.remove("r1")).status, 0);
  assert.equal((await store.store("r1", {})).status, 500);
});

test("registrations: the pair keeps its id, the sink stores for a host that doesn't", async () => {
  const put = [];
  const written = [];
  const { plugins } = await adapt(
    { registrations: { list: async () => [], put: async (r) => void put.push(r), remove: async () => {} } },
    {
      sinkStoresRegistrations: () => true,
      storeRegistration: async (record, instances) => {
        written.push([record.id, instances]);
        return true;
      },
    },
  );
  const store = plugins.registrationStore;
  assert.equal(store.canStore, true);
  assert.equal(store.throughSink, true);
  const record = { fixed: { forUid: "1" }, moving: { forUid: "2" } };
  const first = await store.save(record);
  await store.save(record);
  assert.equal(put[0].id, put[1].id);
  assert.equal((await store.store(first.body.id, { fixedInstances: [] })).status, 200);
  assert.deepEqual(written, [[first.body.id, { fixedInstances: [] }]]);
});

test("registrations: not allowed, this page's memory is used and nothing is asked of the host", async () => {
  const asked = [];
  const ask = (name) => async () => void asked.push(name);
  const memory = { list: async () => "memory", save: async () => "memory", remove: async () => "memory" };
  const { plugins } = await adapt(
    { registrations: { list: ask("list"), put: ask("put"), remove: ask("remove"), storeToStudy: ask("store") } },
    { allowed: () => false, memoryRegistrations: () => memory },
  );
  const store = plugins.registrationStore;
  assert.deepEqual([await store.list([]), await store.save({}), await store.remove("1")], ["memory", "memory", "memory"]);
  assert.equal(store.canStore, false);
  assert.equal((await store.store("1", {})).status, 404);
  assert.deepEqual(asked, []);
});

test("preferences: what the reader chose meanwhile stands; only the viewer's own settings are kept", async () => {
  const answer = deferred();
  const saved = [];
  const { preferences, said } = await adapt({
    preferences: { load: () => answer.promise, save: async (partial) => void saved.push(partial) },
  });
  preferences.setItem("dv-viewer-sidebar-tab", "findings");
  preferences.setItem("something-else", "x");
  answer.resolve({ sidebarTab: "series", readerName: "Ana" });
  await preferences.loading;
  assert.equal(preferences.getItem("dv-viewer-sidebar-tab"), "findings");
  assert.equal(preferences.getItem("dv-identity-name"), "Ana");
  assert.deepEqual(saved, [{ sidebarTab: "findings" }]);
  assert.deepEqual(said, ["loaded"]);
});

test("identity: the host's reader, else the name the reader gave", async () => {
  let who = { name: "Host Reader", id: "r7" };
  const { plugins } = await adapt({ identity: { current: () => who } });
  assert.deepEqual(await plugins.identity.current(), who);
  assert.equal(plugins.identity.set, undefined);
  who = null;
  assert.deepEqual(await plugins.identity.current(), { name: "Local" });
  assert.equal(typeof plugins.identity.set, "function");
});

test("a store without its methods is named and not used", async () => {
  const { plugins, problems } = await adapt({ protocols: { list() {} }, sweets: {}, identity: 5 });
  assert.deepEqual(plugins, {});
  assert.deepEqual(problems, [
    "stores.protocols: has no create(), update(), remove(), reorder()",
    "stores.sweets: is not known",
    "stores.identity: has no current()",
  ]);
});
