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
    measurementReport: false,
    cadMarks: true,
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

test("whether a measurement report is written is true, false or the viewer's own choice", async () => {
  const { readConfig, mergeConfig } = await schema();
  assert.deepEqual(readConfig({ measurementReport: true }), { config: { measurementReport: true }, problems: [] });
  assert.match(readConfig({ measurementReport: "yes" }).problems.join(), /measurementReport: must be true or false/);
  assert.deepEqual(mergeConfig({ measurementReport: true }, readConfig({ measurementReport: null }).config), {});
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
  const answers = [[], [protocol("a")]];
  const slow = deferred();
  let held = false;
  const { plugins } = await adapt({
    protocols: protocols({ list: () => (held ? slow.promise : answers.pop()) }),
  });
  const store = plugins.protocolStore;
  await store.load();
  held = true;
  const again = store.refresh();
  held = false;
  await store.remove("a");
  slow.resolve([protocol("a")]);
  await again;
  assert.deepEqual(store.list(), []);
});

test("protocols: a change has the whole protocol and its version; a refusal keeps what the dialog says", async () => {
  const calls = [];
  const stale = Object.assign(new Error("changed"), { status: 409, code: "stale" });
  let held = protocol("a", { version: 4 });
  const { plugins } = await adapt({
    protocols: protocols({
      list: async () => [held],
      update: async (...call) => {
        calls.push(call);
        if (call[1].name === "no") throw stale;
        held = { ...call[1], version: 5 };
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
  assert.match((await store.store("1", {})).reason, /storing registrations was switched off/);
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

test("preferences: objects go to the host and come back as such, without what can't be used", async () => {
  const saved = [];
  const stored = { segmentLook: { mode: "fill", width: 99, opacity: 0.5 }, brush: "large", later: { keep: 1 } };
  const { preferences } = await adapt({ preferences: { load: async () => stored, save: async (partial) => void saved.push(partial) } });
  await preferences.ready();
  assert.deepEqual(JSON.parse(preferences.getItem("dv-viewer-segments")), { mode: "fill", opacity: 0.5 });
  assert.equal(preferences.getItem("dv-viewer-segment-tool"), null);
  preferences.setItem("dv-viewer-segment-tool", JSON.stringify({ size: 0.1, ball: true, spread: 0.2, through: false }));
  assert.deepEqual(saved, [{ brush: { size: 0.1, ball: true, spread: 0.2, through: false } }]);
});

test("preferences: rules of a newer viewer are held as they are, so that they aren't written over", async () => {
  const overlays = { version: 2, rules: [{ id: "x" }] };
  const { preferences } = await adapt({ preferences: { load: async () => ({ overlays }), save: async () => {} } });
  await preferences.ready();
  assert.deepEqual(JSON.parse(preferences.getItem("dv-viewer-overlays")), overlays);
});

test("preferences: one save at a time, the newest value last, also after the viewer closed", async () => {
  const calls = [];
  const save = (partial) => {
    const answer = deferred();
    calls.push({ partial, answer });
    return answer.promise;
  };
  const { preferences } = await adapt({ preferences: { load: async () => null, save } }, { deadlines: { open: 20, answer: 1000 } });
  for (const tab of ["findings", "series", "report"]) preferences.setItem("dv-viewer-sidebar-tab", tab);
  assert.deepEqual(calls.map((c) => c.partial), [{ sidebarTab: "findings" }]);
  preferences.close();
  calls[0].answer.resolve();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(calls.map((c) => c.partial), [{ sidebarTab: "findings" }, { sidebarTab: "report" }]);
});

test("preferences: nothing is saved before a late host has done what it was asked for; what it takes back goes", async () => {
  const [saved, answers] = [[], []];
  let told = 0;
  let stored = { readerName: "Ana", sidebarTab: "report" };
  let changed;
  const { preferences } = await adapt(
    { preferences: { load: async () => stored, save: (partial) => (saved.push(partial), new Promise((resolve) => answers.push(resolve))), onChange: (fn) => ((changed = fn), () => {}) } },
    { deadlines: { open: 5, answer: 5 }, onUnsaved: () => told++ },
  );
  await preferences.loading;
  stored = { readerName: null };
  changed();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([preferences.getItem("dv-identity-name"), preferences.getItem("dv-viewer-sidebar-tab")], [null, "report"]);
  preferences.setItem("dv-viewer-sidebar-tab", "findings");
  await new Promise((resolve) => setTimeout(resolve, 30));
  preferences.setItem("dv-viewer-sidebar-tab", "series");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([saved, told], [[{ sidebarTab: "findings" }], 1]);
  answers[0]();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(saved, [{ sidebarTab: "findings" }, { sidebarTab: "series" }]);
});

test("preferences: the reader is told once that saving fails, and the next save has what is missing", async () => {
  const saved = [];
  let works = false;
  const save = async (partial) => {
    if (!works) throw new Error("full");
    saved.push(partial);
  };
  let told = 0;
  const { preferences, said } = await adapt({ preferences: { load: async () => null, save } }, { onUnsaved: () => told++ });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  preferences.setItem("dv-viewer-sidebar-tab", "findings");
  await settle();
  preferences.setItem("dv-viewer-sidebar-tab", "report");
  await settle();
  assert.equal(told, 1);
  assert.equal(said.filter((line) => line === "stores.preferences.save() failed: full").length, 2);
  works = true;
  preferences.setItem("dv-identity-name", "Ana");
  await settle();
  assert.deepEqual(saved, [{ sidebarTab: "report", readerName: "Ana" }]);
});

test("preferences: changed elsewhere they are loaded again, but not over what the reader just set", async () => {
  let stored = { sidebarTab: "series", segmentLook: { width: 2 } };
  let listener = null;
  let ended = 0;
  const { preferences } = await adapt({
    preferences: { load: async () => stored, save: () => new Promise(() => {}), onChange: (fn) => ((listener = fn), () => ended++) },
  });
  await preferences.loading;
  preferences.setItem("dv-viewer-sidebar-tab", "report");
  stored = { sidebarTab: "findings", segmentLook: { width: 4 } };
  listener();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(preferences.getItem("dv-viewer-sidebar-tab"), "report");
  assert.deepEqual(JSON.parse(preferences.getItem("dv-viewer-segments")), { width: 4 });
  preferences.close();
  assert.equal(ended, 1);
});

test("identity: the host's reader; without one only the name given in this session, and the reader is told", async () => {
  let who = { name: "Host Reader", id: "r7" };
  const { plugins } = await adapt({
    identity: {
      current: () => {
        if (who === "fails") throw new Error("no server");
        return who === "never" ? new Promise(() => {}) : who;
      },
    },
  });
  const { identity } = plugins;
  assert.deepEqual(await identity.current(), who);
  assert.equal(identity.set, undefined);
  assert.equal(identity.note(), "");
  for (who of [null, "fails", "never", { name: " " }, "a name"]) {
    assert.equal(await identity.current(), null, String(who));
    assert.match(identity.note(), /did not say who you are/);
  }
  identity.set(" Ana ");
  assert.deepEqual(await identity.current(), { name: "Ana" });
  // Somebody else signed in with the host meanwhile: the name given before isn't theirs.
  who = { name: "Bo" };
  assert.deepEqual(await identity.current(), who);
  who = null;
  assert.equal(await identity.current(), null);
});

test("protocols: one saved while the first list is on its way doesn't cost the others", async () => {
  const first = deferred();
  const all = [protocol("o1", { scope: "org" })];
  let asked = 0;
  const { plugins } = await adapt({
    protocols: protocols({
      list: () => (asked++ ? Promise.resolve(all.slice()) : first.promise),
      create: async (p) => {
        const saved = { ...p, id: "new", version: 1 };
        all.push(saved);
        return saved;
      },
    }),
  });
  const store = plugins.protocolStore;
  await store.load();
  await store.save(protocol("", { name: "Mine" }));
  first.resolve([protocol("o1", { scope: "org" })]);
  await tick(5);
  assert.deepEqual(store.list().map((p) => p.id).sort(), ["new", "o1"]);
});

test("protocols: a change the host neither confirms nor lists has failed", async () => {
  let list = async () => [protocol("a")];
  const { plugins } = await adapt({ protocols: protocols({ list: () => list(), create: async () => {} }) });
  const store = plugins.protocolStore;
  await store.load();
  await assert.rejects(store.save(protocol("", { name: "Mine" })), /did not confirm/);
  // One of the same name that was there before is not it.
  await assert.rejects(store.save(protocol("", { name: "a" })), /did not confirm/);
  list = async () => {
    throw new Error("no server");
  };
  await assert.rejects(store.save(protocol("", { name: "Mine" })), /did not confirm/);
  await assert.rejects(store.update("a", { name: "b" }), /did not confirm/);
  list = async () => [protocol("a")];
  await assert.rejects(store.update("a", { name: "b" }), /did not confirm/);
});

test("protocols: the organisation's can't be made or changed when the config says so", async () => {
  const calls = [];
  const note = (name) => async () => void calls.push(name);
  let allowed = true;
  const { plugins } = await adapt(
    {
      protocols: protocols({
        list: async () => [protocol("o", { scope: "org" }), protocol("p")],
        create: note("create"),
        update: note("update"),
        remove: note("remove"),
        reorder: note("reorder"),
      }),
    },
    { allowed: (name) => name !== "editOrgProtocols" || allowed },
  );
  const store = plugins.protocolStore;
  await store.load();
  allowed = false;
  for (const run of [
    () => store.save(protocol("", { scope: "org" })),
    () => store.update("o", { name: "x" }),
    () => store.update("p", { scope: "org" }),
    () => store.remove("o"),
    () => store.reorder("org", ["o"]),
  ]) {
    await assert.rejects(run(), { code: "switched_off" });
  }
  assert.deepEqual(calls, []);
  await store.remove("p");
  assert.deepEqual(calls, ["remove"]);
});

test("registrations: one made while the host's store was off is put there before it goes to the study", async () => {
  const { frCreateMemoryRegistrationStore } = require("../src/viewer/registration-controller.js");
  const calls = [];
  let on = false;
  let fails = false;
  const { plugins } = await adapt(
    {
      registrations: {
        list: async () => [],
        put: async (record) => {
          calls.push(["put", record]);
          if (fails) throw new Error("no server");
        },
        remove: async (id) => void calls.push(["remove", id]),
        storeToStudy: async (id) => void calls.push(["store", id]),
      },
    },
    { allowed: () => on, memoryRegistrations: frCreateMemoryRegistrationStore },
  );
  const store = plugins.registrationStore;
  const pair = (moving) => ({ fixed: { forUid: "1" }, moving: { forUid: moving }, matrix: [1] });
  const { body: here } = await store.save(pair("2"));
  const { body: other } = await store.save(pair("3"));
  assert.deepEqual(calls, []);
  on = true;
  fails = true;
  assert.equal((await store.store(here.id, {})).status, 500);
  assert.deepEqual(calls.splice(0).map(([name]) => name), ["put"]);
  fails = false;
  const stored = await store.store(here.id, {});
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.record, stored.body, "the caller learns the id the host knows");
  const [[, put], [, id]] = calls.splice(0);
  assert.notEqual(put.id, here.id);
  assert.equal(id, put.id);
  assert.equal(stored.body.id, put.id);
  assert.equal("version" in put, false, "the page's own count says nothing to the host");
  // Changed since: the host gets it without the page's version; reset: nothing of it is the host's.
  await store.save({ ...pair("2"), version: 1 });
  assert.equal(calls.splice(0)[0][1].id, put.id);
  assert.equal((await store.remove(other.id)).status, 204);
  assert.deepEqual(calls, []);
});

// The bodies PaneRegistration._persist makes: no id, and the version of the record the reader saw.
const sides = { fixed: { studyUid: "1", forUid: "f" }, moving: { studyUid: "2", forUid: "m" } };
// A host that keeps a version of each record, as a database does. `calls`: what it was asked.
function versioned(records = []) {
  const db = new Map(records.map((r) => [r.id, r]));
  const calls = [];
  const check = (id, version) => {
    const held = db.get(id);
    if (held && held.version !== version) throw Object.assign(new Error("changed"), { status: 409, registration: held });
  };
  return {
    db,
    calls,
    list: async (uids) => (calls.push(["list", uids]), [...db.values()]),
    put: async (record) => {
      calls.push(["put", record]);
      check(record.id, record.version);
      const saved = { ...record, version: (record.version || 0) + 1 };
      db.set(record.id, saved);
      return saved;
    },
    remove: async (id, version) => {
      calls.push(["remove", id, version]);
      check(id, version);
      db.delete(id);
    },
    storeToStudy: async (id) => void calls.push(["store", id]),
  };
}
async function switchedStore(host) {
  const { frCreateMemoryRegistrationStore } = require("../src/viewer/registration-controller.js");
  const allow = { on: true };
  const { plugins } = await adapt(
    { registrations: host },
    { allowed: () => allow.on, memoryRegistrations: frCreateMemoryRegistrationStore },
  );
  return { store: plugins.registrationStore, allow };
}

test("registrations: an edit of a listed record goes out with its id and the version the reader saw", async () => {
  const host = versioned([{ ...sides, id: "H1", version: 3, matrix: [1] }]);
  const { store } = await switchedStore(host);
  await store.list(["1"]);
  host.calls.length = 0;
  const { body } = await store.save({ ...sides, matrix: [2], version: 3 });
  assert.deepEqual(host.calls, [["put", { ...sides, id: "H1", version: 3, matrix: [2] }]]);
  assert.equal(body.version, 4);
  // Another reader's change meanwhile: refused by the host, theirs comes back, and is what the next edit starts from.
  const theirs = { ...sides, id: "H1", version: 9, matrix: [5] };
  host.db.set("H1", theirs);
  assert.deepEqual(await store.save({ ...sides, matrix: [3], version: 4 }), { status: 409, body: { registration: theirs } });
  assert.equal((await store.save({ ...sides, matrix: [3], version: 9 })).status, 200);
  assert.equal(host.calls.at(-1)[1].version, 9);
});

test("registrations: a new one goes out without a version, what it became is edited with its own", async () => {
  const host = versioned();
  const { store } = await switchedStore(host);
  const { body } = await store.save({ ...sides, matrix: [1] });
  assert.equal("version" in host.calls[0][1], false);
  await store.save({ ...sides, matrix: [2], version: body.version });
  assert.deepEqual([host.calls[1][1].id, host.calls[1][1].version], [body.id, 1]);
});

for (const how of ["save", "store"]) {
  test(`registrations: one made while switched off isn't written over the host's (${how})`, async () => {
    const theirs = { ...sides, id: "H1", version: 3, matrix: [1] };
    const host = versioned([theirs]);
    const { store, allow } = await switchedStore(host);
    await store.list(["1"]);
    allow.on = false;
    const { body: here } = await store.save({ ...sides, matrix: [7], version: 3 });
    allow.on = true;
    host.db.set("H1", { ...theirs, version: 4 }); // changed while nobody here was asking
    host.calls.length = 0;
    const edit = { ...sides, matrix: [8], version: here.version };
    const res = await (how === "save" ? store.save(edit) : store.store(here.id, {}));
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { registration: { ...theirs, version: 4 } });
    assert.match(res.reason, /another registration .* is stored/i);
    assert.deepEqual(host.calls, [["list", ["1", "2"]]]);
    // Saved on top of theirs, which the reader has seen now.
    assert.equal((await store.save({ ...sides, matrix: [8], version: 4 })).status, 200);
    assert.deepEqual(host.calls.at(-1), ["put", { ...sides, id: "H1", version: 4, matrix: [8] }]);
  });
}

test("registrations: a pair is the same one whichever frame is the fixed one", async () => {
  const host = versioned([{ ...sides, id: "H1", version: 3, matrix: [1] }]);
  const { store } = await switchedStore(host);
  await store.list(["1"]);
  await store.save({ fixed: sides.moving, moving: sides.fixed, matrix: [2], version: 3 });
  assert.deepEqual([host.calls.at(-1)[1].id, host.calls.at(-1)[1].version], ["H1", 3]);
});

test("registrations: one made while switched off isn't sent while the host can't say what it has", async () => {
  const host = versioned();
  const { store, allow } = await switchedStore(host);
  allow.on = false;
  const { body } = await store.save({ ...sides, matrix: [7] });
  allow.on = true;
  const { list } = host;
  host.list = async () => {
    throw new Error("no server");
  };
  assert.equal((await store.save({ ...sides, matrix: [8], version: body.version })).status, 500);
  assert.equal((await store.store(body.id, {})).status, 500);
  assert.deepEqual(host.calls, []);
  host.list = list;
  assert.equal((await store.store(body.id, {})).status, 200);
});

test("registrations: the store switched off while the host says what it has: nothing more is asked of it", async () => {
  for (const act of ["save", "store", "remove"]) {
    const host = versioned();
    const { store, allow } = await switchedStore(host);
    allow.on = false;
    const { body: here } = await store.save({ ...sides, matrix: [7] });
    allow.on = true;
    const { list } = host;
    host.list = async (uids) => {
      allow.on = false;
      await list(uids);
      return [{ ...sides, id: "H1", version: 1, matrix: [1] }];
    };
    const edit = { ...sides, matrix: [8], version: here.version };
    const res = await (act === "save" ? store.save(edit) : store[act](here.id, {}));
    assert.deepEqual(host.calls.map(([name]) => name), ["list"], act);
    assert.equal(res.status, { save: 200, store: 0, remove: 204 }[act]);
    const kept = (await store.list(["1"])).body.registrations.map((r) => r.matrix);
    assert.deepEqual(kept, { save: [[8]], store: [[7]], remove: [] }[act]);
    if (act === "store") assert.match(res.reason, /storing registrations was switched off/);
  }
});

test("registrations: removing leaves the pair without one: the host's goes too, with its version", async () => {
  const host = versioned([{ ...sides, id: "H1", version: 3, matrix: [1] }]);
  const { store, allow } = await switchedStore(host);
  await store.list(["1"]);
  allow.on = false;
  const { body: here } = await store.save({ ...sides, matrix: [7], version: 3 });
  allow.on = true;
  assert.equal((await store.remove(here.id)).status, 204);
  assert.deepEqual(host.calls.at(-1), ["remove", "H1", 3]);
  assert.equal(host.db.size, 0);
  // One that another reader changed since stays, and comes back as theirs.
  const theirs = { ...sides, id: "H2", version: 1, matrix: [1] };
  host.db.set("H2", theirs);
  await store.list(["1"]);
  host.db.set("H2", { ...theirs, version: 2 });
  assert.deepEqual(await store.remove("H2"), { status: 409, body: { registration: { ...theirs, version: 2 } } });
});

test("registrations: two pages never make up the same id", async () => {
  const { frCreateMemoryRegistrationStore } = require("../src/viewer/registration-controller.js");
  const record = { fixed: { studyUid: "1", forUid: "1" }, moving: { studyUid: "1", forUid: "2" } };
  const [a, b] = await Promise.all([1, 2].map(() => frCreateMemoryRegistrationStore().save(record)));
  assert.notEqual(a.body.id, b.body.id);
});

test("registrations: false is a refusal, for every change", async () => {
  const no = async () => false;
  const { plugins } = await adapt({
    registrations: { list: async () => [{ id: "r1" }], put: no, remove: no, storeToStudy: no },
  });
  const store = plugins.registrationStore;
  await store.list(["1"]);
  assert.equal((await store.save({})).status, 500);
  assert.equal((await store.remove("r1")).status, 500);
  assert.equal((await store.store("r1", {})).status, 500);
});

test("registrations: switched off between the host's answer and the study: not stored, and the reason comes back", async () => {
  const { frCreateMemoryRegistrationStore } = require("../src/viewer/registration-controller.js");
  for (const key of ["registrationStore", "save"]) {
    const off = new Set(["registrationStore"]);
    const put = deferred();
    const calls = [];
    const { plugins } = await adapt(
      {
        registrations: {
          list: async () => [],
          put: () => put.promise,
          remove: async () => {},
          storeToStudy: async (id) => void calls.push(id),
        },
      },
      { allowed: (name) => !off.has(name), memoryRegistrations: frCreateMemoryRegistrationStore },
    );
    const store = plugins.registrationStore;
    const { body } = await store.save({ fixed: { forUid: "1" }, moving: { forUid: "2" } });
    off.clear();
    const done = store.store(body.id, {});
    off.add(key);
    put.resolve();
    const { status, reason } = await done;
    assert.equal(status, 0);
    assert.match(reason, /switched off/);
    assert.deepEqual(calls, []);
  }
});

test("null puts the viewer's own back, also inside a section", async () => {
  const { readConfig, mergeConfig } = await schema();
  const had = {
    tools: { hide: ["zoom"], mouse: { left: "pan", wheel: "zoom" } },
    shortcuts: { cancel: "Q" },
    windowPresets: { CT: [], MR: [] },
    patientBar: ["name"],
    overlay: [],
    dateFormat: "YYYYMMDD",
    theme: { primary: "red", bar: "blue" },
    notice: "a",
    allow: { save: false, measure: false },
  };
  const given = {
    tools: { mouse: { left: null } },
    shortcuts: { "tool-pan": null },
    windowPresets: { CT: null },
    patientBar: null,
    overlay: null,
    dateFormat: null,
    theme: { primary: null },
    notice: null,
    allow: { save: null },
  };
  const { config, problems } = readConfig(given);
  assert.deepEqual(problems, []);
  assert.deepEqual(mergeConfig(had, config), {
    tools: { hide: ["zoom"], mouse: { wheel: "zoom" } },
    shortcuts: { cancel: "Q", "tool-pan": null },
    windowPresets: { MR: [] },
    theme: { bar: "blue" },
    notice: null,
    allow: { measure: false },
  });
  const all = readConfig({ tools: null, shortcuts: null, theme: null, allow: null, panels: null });
  assert.deepEqual(all.problems, []);
  assert.deepEqual(Object.keys(mergeConfig(had, all.config)).sort(), [
    "dateFormat",
    "notice",
    "overlay",
    "patientBar",
    "windowPresets",
  ]);
});

test("states: the host's store is asked and answered as it is, a rejection keeps its code, a silent one is given up", async () => {
  const kept = [];
  const states = {
    list: async (uids) => kept.filter((state) => state.studies.some((uid) => uids.includes(uid))),
    save: async (state) => {
      if (kept.some((held) => held.name === state.name)) throw Object.assign(new Error("taken"), { code: "name_taken" });
      kept.push({ ...state, id: "7" });
    },
    remove: () => new Promise(() => {}),
  };
  const { plugins, problems } = await adapt({ states }, { deadlines: { open: 5, answer: 20 } });
  assert.deepEqual(problems, []);
  await plugins.stateStore.save({ name: "a", studies: ["1"] });
  assert.deepEqual(await plugins.stateStore.list(["1"]), [{ name: "a", studies: ["1"], id: "7" }]);
  assert.deepEqual(await plugins.stateStore.list(["2"]), []);
  await assert.rejects(plugins.stateStore.save({ name: "a", studies: ["1"] }), { code: "name_taken" });
  await assert.rejects(plugins.stateStore.remove("7"), { status: 0 });
  assert.match((await adapt({ states: { list() {} } })).problems[0], /stores\.states: has no save\(\), remove\(\)/);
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

test("messages: a blank translation is left out and named, the others are kept", async () => {
  const { readConfig } = await schema();
  const { config, problems } = readConfig({ messages: { Help: "Ayuda", Close: " ", "{n} pane": { one: "", other: "{n}" }, "{n} image": { other: "{n} imágenes" } } });
  assert.deepEqual(config, { messages: { Help: "Ayuda", "{n} image": { other: "{n} imágenes" } } });
  assert.equal(problems.length, 2);
});
