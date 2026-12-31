/**
 * Hanging protocols: the viewer's copy of the user's own protocols.
 *
 * A protocol holds rules only (no PHI), so the list is kept in this browser's localStorage (key LOCAL_CACHE_KEY, personal
 * protocols; ids "local-..."). No request at all: Organisation protocols and an API client are not part of this
 * viewer. The built-ins come from hanging-protocol.js. Blocked or full storage keeps the list for this page only.
 *
 * Global `DVHangingProtocols` (classic script); module.exports for node tests.
 *   createStore({ storage?, keep? }) -> { accepts, load, refresh, list, save, update, remove, reorder, on, close }
 *   keep: "page" reads the protocols stored before and keeps what changes only in this page's memory (mount's
 *   persistence "none": a saved protocol has words of the study's descriptions).
 *   Other windows of this browser: what one changes, the others have at once (the "storage" event), until close().
 *   load / refresh resolve the list and never reject.
 *   accepts: the members of a protocol that not every store takes, and this one does.
 *   reorder(scope, ids): the whole group's ids in their new order; resolves the new list.
 *   save/update/remove reject with an Error { status, code, message, errors?, protocol? }. errorMessage(err) -> display text.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVHangingProtocols = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const CACHE_PREFIX = "dv-hanging-protocols:";

  // What a stored list may hold: anything else (an older format, a damaged entry) is dropped, not shown.
  function cleanList(value) {
    if (!Array.isArray(value)) return null;
    return value.filter((p) => p && typeof p === "object" && p.id && typeof p.layout === "string" && Array.isArray(p.panes) && p.panes.length > 0);
  }

  function errorMessage(error) {
    const e = error || {};
    // This store's own: its message stays the one a host reads (saveCurrentAs).
    if (e.code === "name_taken" && typeof e.taken === "string") return t("A protocol named \"{name}\" already exists", { name: e.taken });
    if (e.code === "name_taken" || e.code === "too_many_protocols" || e.code === "switched_off") return e.message;
    if (e.code === "invalid_protocol") return (e.errors || []).join("; ") || t("The protocol is not valid.");
    if (e.code === "stale" && e.protocols) return t("The protocols changed in another window. The list was reloaded; try again.");
    if (e.code === "stale") return t("This protocol changed in another window. Check it and try again.");
    if (e.status === 0) return t("Could not reach the server. Try again.");
    if (e.status === 403) return t("You do not have permission to do that.");
    if (e.status === 404) return t("This server cannot store that protocol.");
    return t("That did not work. Try again.");
  }

  const LOCAL_CACHE_KEY = `${CACHE_PREFIX}local`;
  // What stores with keep "page" wrote, for as long as the page is there.
  const PAGE_WRITTEN = new Map();

  // The store: what a protocol server would do for a personal protocol (id, scope, version, order), in this browser.
  function createLocalStore(opts) {
    const stored = () => (opts.storage !== undefined ? opts.storage : (typeof localStorage !== "undefined" ? localStorage : null)); // eslint-disable-line no-undef
    // keep "page": what is written stays in the page's memory (PAGE_WRITTEN), over what the storage had.
    const written = PAGE_WRITTEN;
    const inPage = {
      getItem: (key) => (written.has(key) ? written.get(key) : stored() ? stored().getItem(key) : null),
      setItem: (key, value) => void written.set(key, String(value)),
    };
    const storage = () => (opts.keep === "page" ? inPage : stored());
    const listeners = [];
    let current = null;
    let isHeld = false; // what couldn't be written: the storage's list is older than this page's
    const read = () => {
      try {
        const stored = storage();
        const text = stored ? stored.getItem(LOCAL_CACHE_KEY) : null;
        return (text && cleanList(JSON.parse(text))) || [];
      } catch (error) {
        return [];
      }
    };
    const list = () => {
      if (!current) current = read();
      return current.slice();
    };
    const tell = (next) => {
      listeners.slice().forEach((listener) => {
        try {
          listener(next.slice());
        } catch (error) {
          console.warn("[hanging] protocol list listener failed", error);
        }
      });
    };
    const set = (next) => {
      current = next;
      try {
        const stored = storage();
        if (stored) stored.setItem(LOCAL_CACHE_KEY, JSON.stringify(next));
        isHeld = false;
      } catch (error) {
        isHeld = true; // blocked or full: kept for this page only
      }
      tell(next);
      return next.slice();
    };
    // What another window of this browser has written meanwhile.
    const reread = () => {
      const next = isHeld ? list() : read();
      if (JSON.stringify(next) !== JSON.stringify(list())) {
        current = next;
        tell(next);
      }
      return list();
    };
    const onStorage = (event) => {
      if (event.key === LOCAL_CACHE_KEY || event.key === null) reread();
    };
    const hears = opts.keep !== "page" && opts.storage === undefined && typeof window !== "undefined" && !!window.addEventListener;
    if (hears) window.addEventListener("storage", onStorage);
    const fail = (status, code, message) => Object.assign(new Error(message), { status, code, errors: null, protocol: null, protocols: null });
    const newId = () => `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const KEYS = ["name", "enabled", "auto", "match", "studies", "layout", "link", "panes", "screens", "fold", "emptyPanes", "priors"];
    const content = (input) => KEYS.reduce((out, k) => (input[k] !== undefined ? { ...out, [k]: input[k] } : out), {});
    return {
      accepts: ["emptyPanes", "priors"],
      load: () => Promise.resolve(list()),
      refresh: () => Promise.resolve(reread()),
      list,
      save(protocol) {
        const all = list();
        const body = content(protocol || {});
        if (!body.name || typeof body.layout !== "string" || !Array.isArray(body.panes) || !body.panes.length) return Promise.reject(fail(400, "invalid_protocol", "The protocol is not valid."));
        if (all.some((p) => p.name === body.name)) return Promise.reject(Object.assign(fail(409, "name_taken", `A protocol named "${body.name}" already exists`), { taken: body.name }));
        const saved = { id: newId(), scope: "personal", enabled: true, auto: true, match: {}, link: false, ...body, version: 1, order: null };
        set([saved, ...all]);
        return Promise.resolve(saved);
      },
      update(id, changes) {
        const all = list();
        const at = all.findIndex((p) => p.id === id);
        if (at < 0) return Promise.reject(fail(404, null, "Not found"));
        if (changes && Number.isInteger(changes.version) && changes.version !== all[at].version) return Promise.reject(fail(409, "stale", "stale"));
        const next = all.slice();
        // A member given as undefined goes (a protocol that had screens and has none now).
        const gone = KEYS.filter((k) => changes && k in changes && changes[k] === undefined);
        next[at] = { ...all[at], ...content(changes || {}), version: all[at].version + 1 };
        for (const k of gone) delete next[at][k];
        if (all.some((p, i) => i !== at && p.name === next[at].name) && next[at].name !== all[at].name) {
          return Promise.reject(Object.assign(fail(409, "name_taken", `A protocol named "${next[at].name}" already exists`), { taken: next[at].name }));
        }
        set(next);
        return Promise.resolve(next[at]);
      },
      remove(id) {
        set(list().filter((p) => p.id !== id));
        return Promise.resolve();
      },
      reorder(scope, ids) {
        const all = list();
        const rank = new Map((ids || []).map((id, i) => [id, i]));
        const mine = all.filter((p) => p.scope === scope).sort((a, b) => (rank.has(a.id) ? rank.get(a.id) : 1e9) - (rank.has(b.id) ? rank.get(b.id) : 1e9));
        return Promise.resolve(set([...mine, ...all.filter((p) => p.scope !== scope)]));
      },
      on(listener) {
        listeners.push(listener);
        return () => {
          if (listeners.includes(listener)) listeners.splice(listeners.indexOf(listener), 1);
        };
      },
      close() {
        if (hears) window.removeEventListener("storage", onStorage);
        listeners.length = 0;
      },
    };
  }

  function createStore(options) {
    return createLocalStore(options || {});
  }

  return { createStore, cleanList, errorMessage, CACHE_PREFIX, LOCAL_CACHE_KEY };
});
