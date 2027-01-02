// The host's stores (docs/viewer-host-contract.md section 9.2) as the viewer's own parts use them:
//   adaptStores(stores, deps) -> { plugins, preferences, overlays, problems, close() }
// `plugins` goes to DcmnormViewer.start: protocolStore (the methods of DVHangingProtocols.createStore()), stateStore (saved-states-client.js'),
// registrationStore (registration-controller.js: every answer { status, body }) and identity. `preferences` has Storage's
// methods, for the few settings the viewer keeps; `overlays` is the host's own, for overlay-store.js. A store that rejects, throws, answers late or never answers is named on
// the console and never holds the images up; after close() an answer changes nothing.
//
// deps: {
//   warn(text), clean(list) -> list   DVHangingProtocols.cleanList
//   builtinIds                        ids of the built-in protocols
//   allowed(name)                     config.allow, asked again whenever something is about to go to the host
//   memoryRegistrations()             a store for this page, in the host's one's place (frCreateMemoryRegistrationStore)
//   sinkStoresRegistrations(), storeRegistration(record, instances)   the session's sink
//   onPreferences()                   the preferences are there, or came anew
//   onUnsaved()                       the host didn't take the reader's settings; once, until it takes them again
//   deadlines                         ms: { open, answer }
// }

import { SETTINGS, settingOf, written } from "./settings.js";
import { DEADLINES, LATE, within } from "./within.js";

const METHODS = {
  protocols: ["list", "create", "update", "remove", "reorder"],
  states: ["list", "save", "remove"],
  registrations: ["list", "put", "remove"],
  preferences: ["load", "save"],
  identity: ["current"],
  overlays: ["load", "save"],
  readings: ["list", "create", "update", "remove"],
};
export { DEADLINES };

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const why = (error) => (error && error.message ? error.message : String(error));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const failure = (fields) =>
  Object.assign(new Error(fields.message || "the store did not do it"), { status: null, code: null, ...fields });
// A host's rejection keeps what the dialogs read of it (DVHangingProtocols.errorMessage).
function asFailure(error) {
  const e = isObject(error) || error instanceof Error ? error : {};
  return failure({
    message: why(error),
    status: e.status,
    code: e.code,
    errors: e.errors,
    protocol: e.protocol,
    protocols: e.protocols,
  });
}

/** Why an organisation's protocol isn't touched: the host's config.allow.editOrgProtocols. */
const ORG_OFF = "The organisation's protocols can't be made or changed here.";

function protocolStore(host, deps, deadlines) {
  const { warn } = deps;
  const listeners = new Set();
  let list = [];
  let closed = false;
  let asked = 0; // the newest list asked for
  let reading = 0; // how many are on their way
  let landed = 0; // how many have come
  let latest = null; // the newest one's promise
  const tell = () => {
    if (closed) return;
    for (const listener of [...listeners]) {
      try {
        listener(list.slice());
      } catch (error) {
        warn(`stores.protocols: ${why(error)}`);
      }
    }
  };
  const take = (next) => {
    if (closed) return;
    list = next;
    tell();
  };
  // One that a newer one has overtaken gives what that one brings.
  const read = () => {
    const mine = readOnce(() => (latest === mine ? list.slice() : latest));
    latest = mine;
    return mine;
  };
  const readOnce = async (overtaken) => {
    const mine = ++asked;
    reading++;
    let given;
    try {
      given = await host.list();
    } finally {
      reading--;
    }
    const clean = deps.clean(given);
    if (!clean) throw new Error("list() must give a list");
    const known = clean.filter((p) => !deps.builtinIds.includes(p.id));
    if (mine !== asked) return overtaken();
    landed++;
    take(known);
    return list.slice();
  };
  const inTime = async () => {
    const got = await within(deadlines.answer, read);
    if (got === LATE) throw failure({ message: "stores.protocols.list() did not answer", status: 0 });
    return got;
  };
  // The list in time, or what there is; a later one only fills the menu.
  const ask = async () => {
    try {
      const got = await within(deadlines.open, read);
      if (got === LATE && !closed) warn("stores.protocols.list() has not answered yet: going on without it");
    } catch (error) {
      if (!closed) warn(`stores.protocols.list() failed: ${why(error)}`);
    }
    return list.slice();
  };
  // After a change: a list asked for before it doesn't have it. What else that one has, a new one brings.
  const changed = (next) => {
    asked++;
    take(next);
    if (reading && !closed) read().catch((error) => closed || warn(`stores.protocols.list() failed: ${why(error)}`));
  };
  // After a change that the host answered. Where others change the list too, one read meanwhile may be newer than the
  // answer, and only the list says where the host puts a new one: it is read again. `next()`: the list with the answer in
  // it, for a host that nobody else changes, or whose list doesn't come. `before`: what `landed` was when it was asked.
  const settle = async (before, next, holds = () => true) => {
    if (typeof host.onChange === "function" || landed !== before) {
      try {
        await inTime();
        if (holds()) return;
      } catch (error) {
        if (!closed) warn(`stores.protocols.list() failed: ${why(error)}`);
      }
      if (closed) throw failure({ message: "the viewer is closed", code: "closed" });
    }
    changed(next());
  };
  // The host gave nothing back for a change: its list says whether it was made. -> the protocol `find` gives of it.
  const confirmed = async (name, find) => {
    let got = LATE;
    try {
      got = await within(deadlines.answer, read);
    } catch (error) {
      if (!closed) warn(`stores.protocols.list() failed: ${why(error)}`);
    }
    const found = got === LATE ? null : got.find(find);
    if (!found) throw failure({ message: `stores.protocols.${name}() did not confirm the change`, code: "unconfirmed" });
    return found;
  };
  const guard = (...scopes) => {
    if (scopes.includes("org") && !deps.allowed("editOrgProtocols"))
      throw failure({ message: ORG_OFF, status: 403, code: "switched_off" });
  };
  const scopeOf = (id) => (list.find((p) => p.id === id) || {}).scope;
  const change = async (name, run) => {
    if (closed) throw failure({ message: "the viewer is closed", code: "closed" });
    let got;
    try {
      got = await within(deadlines.answer, run);
    } catch (error) {
      throw asFailure(error);
    }
    if (closed) throw failure({ message: "the viewer is closed", code: "closed" });
    if (got === LATE) throw failure({ message: `stores.protocols.${name}() did not answer`, status: 0 });
    return got;
  };
  // Changed at the host by someone else: the list is read again, once more for what was told while it was being read.
  let isFollowing = false;
  let isStale = false;
  const follow = async () => {
    isStale = true;
    if (isFollowing) return;
    isFollowing = true;
    while (isStale && !closed) {
      isStale = false;
      try {
        if ((await within(deadlines.answer, read)) === LATE && !closed) warn("stores.protocols.list() did not answer after a change");
      } catch (error) {
        if (!closed) warn(`stores.protocols.list() failed: ${why(error)}`);
      }
    }
    isFollowing = false;
  };
  let unfollow = null;
  if (typeof host.onChange === "function") {
    try {
      unfollow = host.onChange(() => void follow());
    } catch (error) {
      warn(`stores.protocols.onChange() failed: ${why(error)}`);
    }
  }
  const usable = (value) => (deps.clean([value]) || [])[0];
  return {
    hasOrg: true, // "Organization" can be chosen for a protocol
    accepts: Array.isArray(host.accepts) ? [...host.accepts] : [],
    load: ask,
    // As load, but what is wrong is told: a caller has to know that the list is still the old one.
    refresh: () => inTime().catch((error) => Promise.reject(asFailure(error))),
    list: () => list.slice(),
    async save(protocol) {
      guard(protocol.scope);
      const before = new Set(list.map((p) => p.id));
      const had = landed;
      const saved = usable(await change("create", () => host.create(protocol)));
      if (!saved) {
        const made = (p) => !before.has(p.id) && p.name === protocol.name && p.scope === protocol.scope;
        return confirmed("create", made);
      }
      await settle(
        had,
        () => [saved, ...list.filter((p) => p.id !== saved.id)],
        () => list.some((p) => p.id === saved.id),
      );
      return saved;
    },
    async update(id, { version, ...changes }) {
      const before = list.find((p) => p.id === id);
      if (!before) throw failure({ message: "Not found", status: 404 });
      const next = { ...before, ...changes };
      const had = landed;
      guard(before.scope, next.scope);
      const saved = usable(await change("update", () => host.update(id, next, version ?? before.version)));
      if (!saved) {
        // Changed in some way, or it was as asked for already: a host may write a value its own way.
        const made = (p) => p.id === id && (!same(p, before) || same({ ...p, ...changes }, p));
        return confirmed("update", made);
      }
      await settle(had, () => list.map((p) => (p.id === id && !(p.version > saved.version) ? saved : p)));
      return saved;
    },
    async remove(id) {
      guard(scopeOf(id));
      const had = landed;
      await change("remove", () => host.remove(id));
      await settle(had, () => list.filter((p) => p.id !== id));
    },
    async reorder(scope, ids) {
      guard(scope);
      const had = landed;
      const given = await change("reorder", () => host.reorder(scope, ids));
      asked++;
      if (!Array.isArray(given)) return ask(); // an order of their own may have changed in them
      await settle(had, () => deps.clean(given).filter((p) => !deps.builtinIds.includes(p.id)));
      return list.slice();
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      listeners.clear();
      try {
        if (typeof unfollow === "function") unfollow();
      } catch (error) {
        warn(`stores.protocols.onChange(): ${why(error)}`);
      }
    },
  };
}

const registrationId = () =>
  `reg-${Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) => n.toString(16).padStart(8, "0")).join("")}`;

function registrationStore(host, deps, deadlines) {
  const { warn } = deps;
  const known = new Map(); // id -> the host's record
  const own = new Map(); // id -> a record made while the host's store was off: the host has never had it
  let closed = false;
  let memory = null;
  const off = () => {
    if (deps.allowed("registrationStore")) return null;
    memory = memory || deps.memoryRegistrations();
    return memory;
  };
  // run()'s answer as { status, body }: body(answer) of a good one, where `false` is none; 0 for none in time.
  const answer = async (name, run, body, ms = deadlines.answer) => {
    if (closed) return { status: 0, body: null };
    try {
      const got = await within(ms, run);
      if (closed) return { status: 0, body: null };
      if (got === false) {
        warn(`stores.registrations.${name}() refused`);
        return { status: 500, body: null };
      }
      if (got !== LATE) return body(got);
      warn(`stores.registrations.${name}() has not answered`);
      return { status: 0, body: null };
    } catch (error) {
      if (!closed) warn(`stores.registrations.${name}() failed: ${why(error)}`);
      const status = error && Number.isInteger(error.status) ? error.status : 500;
      const other = error && isObject(error.registration) ? remember(error.registration) : null;
      return { status: other ? 409 : status, body: other ? { registration: other } : null };
    }
  };
  const remember = (record) => {
    if (record && record.id) known.set(record.id, record);
    return record;
  };
  // One pair of frames, whichever of the two is the fixed one: the viewer shows one registration of it.
  const ofPair = (record) => {
    const pair = [record.moving?.forUid, record.fixed?.forUid].sort().join("|");
    return (r) => [r.moving?.forUid, r.fixed?.forUid].sort().join("|") === pair;
  };
  const find = (records, record) => [...records.values()].find(ofPair(record)) || null;
  const list = (studyUids) =>
    answer(
      "list",
      () => host.list(studyUids),
      (got) => {
        if (!Array.isArray(got)) throw new Error("list() must give a list");
        return { status: 200, body: { registrations: got.filter(isObject).map(remember) } };
      },
    );
  // The host has the pair: what the page kept of it is done with.
  const forget = (record) => {
    for (const [id] of [...own].filter(([, r]) => ofPair(record)(r))) {
      own.delete(id);
      memory.remove(id);
    }
  };
  // What the host has for a pair made on this page, read now: { status, record }, null for none.
  const theirs = async (record) => {
    const uids = [...new Set([record.fixed?.studyUid, record.moving?.studyUid].filter(Boolean))];
    const res = await list(uids);
    if (res.status !== 200) return res;
    const found = res.body.registrations.find(ofPair(record)) || null;
    if (!found) for (const [id] of [...known].filter(([, r]) => ofPair(record)(r))) known.delete(id);
    return { status: 200, record: found };
  };
  // The version that the reader saw goes to the host. One without a version is a new record.
  const put = (sent) =>
    answer(
      "put",
      () => host.put(sent),
      (got) => ({ status: 200, body: remember({ ...sent, ...(isObject(got) ? got : {}) }) }),
    );
  // A record made while the host's store was off. Its version is the page's own count. It is never written over one that
  // the host has: the reader hasn't seen that one. null when the store was switched off meanwhile: nothing was sent.
  const ANOTHER = "Another registration of these series is stored already: it is shown, yours was not saved.";
  const putOwn = async (record) => {
    const there = await theirs(record);
    if (off()) return null;
    if (there.status !== 200) return there;
    if (there.record) {
      forget(record);
      return { status: 409, body: { registration: there.record }, reason: ANOTHER };
    }
    const { version, ...made } = record;
    const res = await put({ ...made, id: registrationId() });
    if (res.status === 200 || res.body?.registration) forget(record);
    return res;
  };
  const NOT_STORED = "The registration was not saved to the study: ";
  const switchedOff = () => {
    const what = !deps.allowed("registrationStore") ? "storing registrations" : !deps.allowed("save") ? "saving" : "";
    return what && { status: 0, body: null, reason: `${NOT_STORED}${what} was switched off.` };
  };
  return {
    ofHost: true, // asked for what it has, whatever the study's source is
    // "Save registration to study" is offered: the host does it, or the session's sink.
    get canStore() {
      return !switchedOff() && (typeof host.storeToStudy === "function" || this.throughSink);
    },
    get throughSink() {
      return typeof host.storeToStudy !== "function" && deps.sinkStoresRegistrations();
    },
    // Whether the host is asked; while it isn't, what is made stays on the page.
    get listens() {
      return deps.allowed("registrationStore");
    },
    list: (studyUids) => (off() || { list }).list(studyUids),
    async save(record) {
      if (!off()) {
        if (!find(own, record)) return put({ ...record, id: record.id || find(known, record)?.id || registrationId() });
        const given = await putOwn(record);
        if (given) return given;
      }
      const res = await off().save(record);
      if (res.status === 200 && res.body) own.set(res.body.id, res.body);
      return res;
    },
    // Afterwards the pair has no stored registration: one made while the host's store was off has the host's under it.
    async remove(id) {
      const here = own.get(id);
      const instead = off();
      if (here) forget(here);
      if (instead) return instead.remove(id);
      let record = known.get(id) || { id };
      if (here) {
        record = find(known, here);
        if (!record) {
          const there = await theirs(here);
          if (there.status !== 200) return there;
          record = there.record;
        }
        if (!record || off()) return { status: 204, body: null };
      }
      return answer(
        "remove",
        () => host.remove(record.id, record.version),
        () => {
          known.delete(record.id);
          return { status: 204, body: null };
        },
      );
    },
    async store(id, instances) {
      const refused = switchedOff();
      if (refused) return refused;
      if (!this.canStore) return { status: 404, body: null };
      let record = known.get(id);
      let moved = null; // the record the host has been given here, under another id than the caller knows
      if (!record) {
        // Made while the host's store was off: it gets it first, and that one is stored.
        if (!own.has(id)) return { status: 404, body: null };
        const given = await putOwn(own.get(id));
        if (!given) return switchedOff();
        if (given.status !== 200) return given;
        record = moved = given.body;
        const meanwhile = switchedOff();
        if (meanwhile) return { ...meanwhile, record };
      }
      const run = this.throughSink ? () => deps.storeRegistration(record, instances) : () => host.storeToStudy(record.id);
      // A sink may ask the person first (a name, a folder): no deadline there.
      const ms = this.throughSink ? 2 ** 31 - 1 : deadlines.answer;
      const res = await answer("storeToStudy", run, () => ({ status: 200, body: record }), ms);
      return moved ? { ...res, record } : res;
    },
    close() {
      closed = true;
    },
  };
}

const NOBODY = "This page did not say who you are. The name is used until the viewer closes, and is not kept.";

// The host's reader. Where it names nobody, or fails, the viewer asks: the name given then is this session's alone, and
// one that this browser keeps from before is never read (it may be somebody else's).
function identityOf(host, deps, deadlines) {
  let knows = false; // the host named somebody: the name isn't asked for, nor changed
  let given = null;
  return {
    async current() {
      let who = null;
      try {
        who = await within(deadlines.answer, () => host.current());
      } catch (error) {
        deps.warn(`stores.identity.current() failed: ${why(error)}`);
      }
      if (who === LATE) deps.warn("stores.identity.current() has not answered");
      knows = isObject(who) && typeof who.name === "string" && who.name.trim() !== "";
      if (knows) given = null;
      return knows ? who : given;
    },
    /** What the dialog that asks for the name says besides. */
    note: () => (knows ? "" : NOBODY),
    get set() {
      if (knows) return undefined;
      return (name) => {
        const text = String(name ?? "").trim();
        given = text ? { name: text } : null;
      };
    },
  };
}

// The reader's settings (settings.js) at the host. One save at a time, each with the newest of everything that isn't saved
// yet: an older value never lands last, also when the host is late: the next one waits for it, however long. What a save
// failed with goes with the next one.
function preferencesOf(host, deps, deadlines) {
  const held = {};
  const unsaved = new Map(); // name -> the value that the host has yet to take
  const setAt = {}; // name -> which change it was
  let changes = 0;
  let closed = false;
  let isSaving = false;
  let isUnsaid = true; // the reader has not been told yet that saving fails
  let asked = 0; // the newest load()

  const load = async () => {
    const mine = ++asked;
    const before = changes;
    let stored;
    try {
      stored = await host.load();
    } catch (error) {
      if (!closed) deps.warn(`stores.preferences.load() failed: ${why(error)}`);
      return;
    }
    if (closed || mine !== asked || !isObject(stored)) return;
    for (const [name, setting] of Object.entries(SETTINGS)) {
      if (unsaved.has(name) || setAt[name] > before) continue; // set by the reader since: the stored value comes too late
      const value = setting.read(stored[name]);
      if (value !== null) held[name] = written(setting, value);
      else if (setting.isForeign && setting.isForeign(stored[name])) held[name] = JSON.stringify(stored[name]); // so that nobody writes over it
      else if (stored[name] === null) delete held[name]; // taken back
    }
    deps.onPreferences();
  };

  const save = async () => {
    if (isSaving || !unsaved.size) return;
    isSaving = true;
    const sent = new Map(unsaved);
    let isFailed = false;
    const failed = (error) => {
      deps.warn(`stores.preferences.save() failed: ${why(error)}`);
      if (isUnsaid && !closed && deps.onUnsaved) deps.onUnsaved();
      isUnsaid = false;
    };
    try {
      const saving = new Promise((resolve) => resolve(host.save(Object.fromEntries(sent))));
      if ((await within(deadlines.answer, () => saving)) === LATE) failed("it has not answered yet");
      await saving;
      isUnsaid = true;
      for (const [name, value] of sent) if (unsaved.get(name) === value) unsaved.delete(name);
    } catch (error) {
      isFailed = true;
      failed(error);
    }
    isSaving = false;
    // What came meanwhile. After a failure only that, not the same again.
    if (isFailed ? [...unsaved].some(([name, value]) => sent.get(name) !== value) : unsaved.size) void save();
  };

  const set = (key, value) => {
    const [name, setting] = settingOf(key) || [];
    if (!name || closed) return;
    setAt[name] = ++changes;
    if (held[name] === value) return;
    held[name] = value;
    unsaved.set(name, value !== null && setting.isObject ? JSON.parse(value) : value);
    void save();
  };

  let unfollow = null;
  if (typeof host.onChange === "function") {
    try {
      unfollow = host.onChange(() => void (closed || load()));
    } catch (error) {
      deps.warn(`stores.preferences.onChange() failed: ${why(error)}`);
    }
  }
  const loading = load();
  return {
    loading,
    /** Once they are there, or the viewer has waited long enough. */
    ready: () => within(deadlines.open, () => loading).then(() => {}),
    getItem: (key) => held[(settingOf(key) || [])[0]] ?? null,
    setItem: (key, value) => set(key, String(value)),
    removeItem: (key) => set(key, null),
    close() {
      closed = true; // what isn't saved yet still goes to the host
      if (typeof unfollow !== "function") return;
      try {
        unfollow();
      } catch (error) {
        deps.warn(`stores.preferences.onChange(): ${why(error)}`);
      }
    },
  };
}

// Saved states (src/viewer/saved-states-client.js), as the menu and the dialogs use them: in time, or an error.
function stateStore(host, deadlines) {
  let closed = false;
  const ask = async (name, run) => {
    let got;
    try {
      got = await within(deadlines.answer, run);
    } catch (error) {
      throw asFailure(error);
    }
    if (closed) throw failure({ message: "the viewer is closed", code: "closed" });
    if (got === LATE) throw failure({ message: `stores.states.${name}() did not answer`, status: 0 });
    return got;
  };
  return {
    list: (studyUids) => ask("list", () => host.list(studyUids)),
    save: (state) => ask("save", () => host.save(state)),
    remove: (id) => ask("remove", () => host.remove(id)),
    close() {
      closed = true;
    },
  };
}

/** The stores that can be used, and a line for each that can't. */
export function readStores(given) {
  const problems = [];
  if (given === undefined || given === null) return { stores: {}, problems };
  if (!isObject(given)) return { stores: {}, problems: ["stores: must be an object"] };
  const stores = {};
  for (const [name, store] of Object.entries(given)) {
    if (store === undefined || store === null) continue;
    if (!Object.hasOwn(METHODS, name)) {
      problems.push(`stores.${name}: is not known`);
      continue;
    }
    const missing = METHODS[name].filter((method) => typeof store[method] !== "function");
    if (missing.length) problems.push(`stores.${name}: has no ${missing.join("(), ")}()`);
    else stores[name] = store;
  }
  return { stores, problems };
}

export function adaptStores(given, deps) {
  const { stores, problems } = readStores(given);
  const deadlines = { ...DEADLINES, ...(deps.deadlines || {}) };
  const preferences = stores.preferences ? preferencesOf(stores.preferences, deps, deadlines) : null;
  const plugins = {};
  if (stores.protocols) plugins.protocolStore = protocolStore(stores.protocols, deps, deadlines);
  if (stores.readings) plugins.readingHost = stores.readings; // as it is: src/reading/store.js waits for it and checks what it gives
  if (stores.states) plugins.stateStore = stateStore(stores.states, deadlines);
  if (stores.registrations) plugins.registrationStore = registrationStore(stores.registrations, deps, deadlines);
  if (stores.identity) plugins.identity = identityOf(stores.identity, deps, deadlines);
  return {
    plugins,
    preferences,
    overlays: stores.overlays || null,
    problems,
    close() {
      for (const part of [...Object.values(plugins).filter((one) => one !== stores.readings), preferences]) if (part && part.close) part.close();
    },
  };
}
