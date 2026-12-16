// The host's stores (docs/viewer-host-contract.md section 9.2) as the viewer's own parts use them:
//   adaptStores(stores, deps) -> { plugins, preferences, problems, close() }
// `plugins` goes to DcmnormViewer.start: protocolStore (the methods of DVHangingProtocols.createStore()),
// registrationStore (registration-controller.js: every answer { status, body }) and identity. `preferences` has Storage's
// methods, for the few settings the viewer keeps. A store that rejects, throws, answers late or never answers is named on
// the console and never holds the images up; after close() an answer changes nothing.
//
// deps: {
//   warn(text), clean(list) -> list   DVHangingProtocols.cleanList
//   builtinIds                        ids of the built-in protocols
//   allowed(name)                     config.allow
//   memoryRegistrations()             a store for this page, in the host's one's place (frCreateMemoryRegistrationStore)
//   sinkStoresRegistrations(), storeRegistration(record, instances)   the session's sink
//   localIdentity                     DVIdentity.local(...): the name the reader gave, where the host knows nobody
//   onPreferences()                   the preferences are there
//   deadlines                         ms: { open, answer }
// }

const METHODS = {
  protocols: ["list", "create", "update", "remove", "reorder"],
  registrations: ["list", "put", "remove"],
  preferences: ["load", "save"],
  identity: ["current"],
};
export const DEADLINES = Object.freeze({ open: 2000, answer: 10000 });

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const why = (error) => (error && error.message ? error.message : String(error));
const LATE = Symbol("late");

// What run() gives, or LATE after `ms`.
function within(ms, run) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms);
  });
  const answer = new Promise((resolve) => resolve(run()));
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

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

function protocolStore(host, deps, deadlines) {
  const { warn } = deps;
  const listeners = new Set();
  let list = [];
  let closed = false;
  let asked = 0; // the newest list asked for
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
  const read = async () => {
    const mine = ++asked;
    const given = await host.list();
    const clean = deps.clean(given);
    if (!clean) throw new Error("list() must give a list");
    const known = clean.filter((p) => !deps.builtinIds.includes(p.id));
    if (mine === asked) take(known);
    return list.slice();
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
  const usable = (value) => (deps.clean([value]) || [])[0];
  return {
    hasOrg: true, // "Organization" can be chosen for a protocol
    load: ask,
    refresh: ask,
    list: () => list.slice(),
    async save(protocol) {
      const saved = usable(await change("create", () => host.create(protocol)));
      if (saved) {
        asked++;
        take([saved, ...list.filter((p) => p.id !== saved.id)]);
        return saved;
      }
      // It gave nothing back: the list says what it is now.
      await ask();
      return list.find((p) => p.name === protocol.name && p.scope === protocol.scope) || protocol;
    },
    async update(id, { version, ...changes }) {
      const before = list.find((p) => p.id === id);
      if (!before) throw failure({ message: "Not found", status: 404 });
      const next = { ...before, ...changes };
      const saved = usable(await change("update", () => host.update(id, next, version ?? before.version)));
      if (!saved) {
        await ask();
        return list.find((p) => p.id === id) || next;
      }
      asked++;
      take(list.map((p) => (p.id === id ? saved : p)));
      return saved;
    },
    async remove(id) {
      await change("remove", () => host.remove(id));
      asked++;
      take(list.filter((p) => p.id !== id));
    },
    async reorder(scope, ids) {
      const given = await change("reorder", () => host.reorder(scope, ids));
      asked++;
      if (!Array.isArray(given)) return ask(); // an order of their own may have changed in them
      take(deps.clean(given).filter((p) => !deps.builtinIds.includes(p.id)));
      return list.slice();
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}

const registrationId = () =>
  `reg-${Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) => n.toString(16).padStart(8, "0")).join("")}`;

function registrationStore(host, deps, deadlines) {
  const { warn } = deps;
  const known = new Map(); // id -> record
  let closed = false;
  let memory = null;
  const off = () => {
    if (deps.allowed("registrationStore")) return null;
    memory = memory || deps.memoryRegistrations();
    return memory;
  };
  // run()'s answer as { status, body }: body(answer) of a good one; 0 for none in time.
  const answer = async (name, run, body, ms = deadlines.answer) => {
    if (closed) return { status: 0, body: null };
    try {
      const got = await within(ms, run);
      if (closed) return { status: 0, body: null };
      if (got !== LATE) return body(got);
      warn(`stores.registrations.${name}() has not answered`);
      return { status: 0, body: null };
    } catch (error) {
      if (!closed) warn(`stores.registrations.${name}() failed: ${why(error)}`);
      const status = error && Number.isInteger(error.status) ? error.status : 500;
      const other = error && isObject(error.registration) ? error.registration : null;
      return { status: other ? 409 : status, body: other ? { registration: other } : null };
    }
  };
  const remember = (record) => {
    if (record && record.id) known.set(record.id, record);
    return record;
  };
  return {
    ofHost: true, // asked for what it has, whatever the study's source is
    // "Save registration to study" is offered: the host does it, or the session's sink.
    get canStore() {
      return deps.allowed("registrationStore") && (typeof host.storeToStudy === "function" || this.throughSink);
    },
    get throughSink() {
      return typeof host.storeToStudy !== "function" && deps.sinkStoresRegistrations();
    },
    list: (studyUids) =>
      (off() || {}).list?.(studyUids) ??
      answer(
        "list",
        () => host.list(studyUids),
        (got) => {
          if (!Array.isArray(got)) throw new Error("list() must give a list");
          return { status: 200, body: { registrations: got.filter(isObject).map(remember) } };
        },
      ),
    save(record) {
      const instead = off();
      if (instead) return instead.save(record);
      const same = [...known.values()].find(
        (r) => r.moving?.forUid === record.moving?.forUid && r.fixed?.forUid === record.fixed?.forUid,
      );
      const sent = { ...record, id: record.id || (same && same.id) || registrationId() };
      return answer(
        "put",
        () => host.put(sent),
        (got) => ({ status: 200, body: remember({ ...sent, ...(isObject(got) ? got : {}) }) }),
      );
    },
    remove(id) {
      const instead = off();
      if (instead) return instead.remove(id);
      return answer(
        "remove",
        () => host.remove(id),
        () => {
          known.delete(id);
          return { status: 204, body: null };
        },
      );
    },
    store(id, instances) {
      if (!this.canStore) return Promise.resolve({ status: 404, body: null });
      const record = known.get(id) || { id };
      const run = this.throughSink
        ? () => deps.storeRegistration(record, instances)
        : () => host.storeToStudy(id);
      const done = (got) => ({ status: got === false ? 500 : 200, body: got === false ? null : record });
      // A sink may ask the person first (a name, a folder): no deadline there.
      return answer("storeToStudy", run, done, this.throughSink ? 2 ** 31 - 1 : deadlines.answer);
    },
    close() {
      closed = true;
    },
  };
}

function identityOf(host, deps, deadlines) {
  let knows = false; // the host named somebody: the reader's own name isn't asked for, nor changed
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
      return knows ? who : deps.localIdentity.current();
    },
    get set() {
      return knows ? undefined : (name) => deps.localIdentity.set(name);
    },
  };
}

// The viewer's keys in Storage -> their names in the host's preferences.
const PREFERENCES = { "dv-viewer-sidebar-tab": "sidebarTab", "dv-identity-name": "readerName" };

function preferencesOf(host, deps) {
  const held = {};
  const chosen = new Set(); // set by the reader since: the stored value comes too late
  let closed = false;
  const loading = new Promise((resolve) => resolve(host.load())).then(
    (stored) => {
      if (closed || !isObject(stored)) return;
      for (const name of Object.values(PREFERENCES)) {
        if (!chosen.has(name) && typeof stored[name] === "string") held[name] = stored[name];
      }
      deps.onPreferences();
    },
    (error) => {
      if (!closed) deps.warn(`stores.preferences.load() failed: ${why(error)}`);
    },
  );
  const set = (key, value) => {
    const name = PREFERENCES[key];
    if (!name || closed) return;
    chosen.add(name);
    if (held[name] === value) return;
    held[name] = value;
    new Promise((resolve) => resolve(host.save({ [name]: value }))).catch((error) =>
      deps.warn(`stores.preferences.save() failed: ${why(error)}`),
    );
  };
  return {
    loading,
    getItem: (key) => held[PREFERENCES[key]] ?? null,
    setItem: (key, value) => set(key, String(value)),
    removeItem: (key) => set(key, null),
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
  const preferences = stores.preferences ? preferencesOf(stores.preferences, deps) : null;
  const plugins = {};
  if (stores.protocols) plugins.protocolStore = protocolStore(stores.protocols, deps, deadlines);
  if (stores.registrations) plugins.registrationStore = registrationStore(stores.registrations, deps, deadlines);
  if (stores.identity) plugins.identity = identityOf(stores.identity, deps, deadlines);
  return {
    plugins,
    preferences,
    problems,
    close() {
      for (const part of [...Object.values(plugins), preferences]) if (part && part.close) part.close();
    },
  };
}
