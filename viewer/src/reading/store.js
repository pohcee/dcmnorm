// Where the reader's reading protocols are kept: in this browser, or by the host (stores.readings, types/contract.d.ts).
//
//   createReadingStore({ host, storage, keep, warn, validate }) -> { list(), load(), create(protocol), update(id, protocol, version), remove(id), on(fn), close() }
//     list()   those that are known: [{ id, version, protocol }]; one that isn't a reading protocol is left out, and named on the console
//     load()   reads them; never rejects
//     on(fn)   the list is another now -> a function that ends it
//     keep: "page" keeps what changes only while the page is there (persistence "none")
//   create and update reject with what the host rejects with; `status` 409 where the stored one is newer than `version`.
import { within, LATE, DEADLINES } from "../config/within.js";

export const KEY = "dv-reading-protocols:local";
const MOST = 200;
const ofPage = new Map(); // KEY -> the list, where nothing may be kept

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const text = (error) => (error && error.message ? error.message : String(error));

// The browser's own, with the host's methods.
function localHost(storage, keep) {
  const read = () => {
    if (ofPage.has(KEY)) return ofPage.get(KEY);
    try {
      const list = JSON.parse((storage && storage.getItem(KEY)) || "[]");
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  const write = (list) => {
    try {
      if (keep === "page") throw new Error("nothing is kept");
      storage.setItem(KEY, JSON.stringify(list));
      ofPage.delete(KEY);
    } catch {
      ofPage.set(KEY, list);
    }
  };
  const conflict = (status) => Object.assign(new Error(status === 404 ? "it is not there any more" : "it was changed meanwhile"), { status });
  return {
    list: async () => read(),
    async create(protocol) {
      const made = { id: `reading-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, version: 1, protocol };
      const list = read();
      if (list.length >= MOST) throw new Error(`this browser keeps ${MOST} reading protocols at most: delete one first`);
      write([made, ...list]);
      return made;
    },
    async update(id, protocol, version) {
      const list = read();
      const held = list.find((one) => one.id === id);
      if (!held) throw conflict(404);
      if (version !== undefined && held.version !== version) throw conflict(409);
      const next = { id, version: held.version + 1, protocol };
      write(list.map((one) => (one.id === id ? next : one)));
      return next;
    },
    remove: async (id) => write(read().filter((one) => one.id !== id)),
  };
}

export function createReadingStore({ host = null, storage = null, keep, validate, warn = (said) => console.warn(`[reading] ${said}`) } = {}) {
  const kept = host || localHost(storage, keep);
  const listeners = new Set();
  let list = [];
  let closed = false;
  let turn = 0;
  let unfollow = null;
  let loading = 0; // the turn of a list that is being read

  const take = (next) => {
    if (closed) return;
    list = next;
    for (const fn of [...listeners]) fn();
  };
  const usable = (one) => {
    if (!isObject(one) || typeof one.id !== "string" || !one.id) return null;
    const { valid, errors } = validate(one.protocol);
    if (!valid) warn(`the reading protocol ${one.id} can't be used: ${errors.slice(0, 3).join("; ")}`);
    return valid ? { id: one.id, ...(one.version !== undefined ? { version: one.version } : {}), protocol: structuredClone(one.protocol) } : null;
  };
  async function load() {
    const mine = ++turn;
    loading = mine;
    try {
      const given = await within(DEADLINES.answer, () => kept.list());
      if (mine !== turn || closed) return;
      if (given === LATE || !Array.isArray(given)) return void warn(given === LATE ? "stores.readings.list() did not answer" : "stores.readings.list() must give a list");
      take(given.map(usable).filter(Boolean));
    } catch (error) {
      if (!closed) warn(`the reading protocols could not be read: ${text(error)}`);
    } finally {
      if (loading === mine) loading = 0;
    }
  }
  // What was changed is newer than a list that is on its way, which is read again.
  const changed = (next) => {
    turn += 1;
    take(next);
    if (loading) void load();
  };
  const asked = async (name, run) => {
    if (closed) throw new Error("the viewer is closed");
    const got = await within(DEADLINES.answer, run);
    if (got === LATE) throw new Error(`stores.readings.${name}() did not answer`);
    return got;
  };
  // The host's answer is the stored one; without one its list says what was stored.
  async function settled(got, find) {
    const made = got ? usable(got) : null;
    if (made) {
      changed([made, ...list.filter((one) => one.id !== made.id)]);
      return made;
    }
    await load();
    const found = list.find(find);
    if (!found) throw new Error("the change was not confirmed");
    return found;
  }

  if (typeof kept.onChange === "function") {
    try {
      unfollow = kept.onChange(() => void load());
    } catch (error) {
      warn(`stores.readings.onChange() failed: ${text(error)}`);
    }
  }
  // In whatever order a server gives the members back.
  const sorted = (value) => (Array.isArray(value) ? value.map(sorted) : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value);
  const same = (protocol) => (one) => JSON.stringify(sorted(one.protocol)) === JSON.stringify(sorted(protocol));
  return {
    list: () => structuredClone(list),
    load,
    create: async (protocol) => settled(await asked("create", () => kept.create(structuredClone(protocol))), same(protocol)),
    update: async (id, protocol, version) => settled(await asked("update", () => kept.update(id, structuredClone(protocol), version)), (one) => one.id === id && (same(protocol)(one) || (version !== undefined && one.version !== version))),
    async remove(id) {
      await asked("remove", () => kept.remove(id));
      changed(list.filter((one) => one.id !== id));
    },
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() {
      closed = true;
      listeners.clear();
      if (typeof unfollow === "function") unfollow();
    },
  };
}
