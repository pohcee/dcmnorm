/**
 * Hanging protocols (#370): the viewer's copy of the org and personal protocols. Design: docs/hanging-protocols.md, section 4.
 *
 * A protocol holds rules only (no PHI), so the list is kept in localStorage, one key per tenant and user: a second user on
 * this browser has their own key and never reads the first's personal protocols. It is therefore left in place on logout.
 * A session with no user in its token (a share link) has no key and caches nothing.
 *
 * load() never rejects and never delays an open by more than timeoutMs (800 ms): the cached list at once with a refresh in
 * the background for the next open, or with no cache the API's answer, else []. Any failure (an old api-server's 404, a
 * session without rights, a timeout, blocked storage) leaves the cache or [] and at most a console.warn: viewing never
 * depends on this. The session is not touched either, which is why this has its own fetch wrapper and not utils.js's
 * request() (a 401 there logs out, a 500 there alert()s).
 * Answers can arrive out of order (#1413): a list fetched before a later refresh, or before a save/edit/delete/reorder
 * here, is out of date and is not applied (it would drop the protocol just saved).
 *
 * Global `SBHangingProtocols` (classic script); module.exports for test/hanging-protocol-client.test.js.
 *   createStore({ fetchFn?, apiHost?, getToken?, storage?, timeoutMs? }) -> { load, refresh, list, save, update, remove, reorder, on }
 *   createStore({ local: true, storage? }): the local viewer's (#1513, no server): the same interface over this browser's
 *   localStorage only (key LOCAL_CACHE_KEY, personal protocols; ids "local-..."), no request at all. The built-ins come
 *   from hanging-protocol.js as in the cloud viewer.
 *   reorder(scope, ids): the whole group's ids in their new order (#1088); resolves the new list.
 *   save/update/remove reject with an Error { status, code, message, errors?, protocol? }. errorMessage(err) -> display text.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SBHangingProtocols = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CACHE_PREFIX = "sb-hanging-protocols:";
  const LOAD_TIMEOUT_MS = 800;

  function tokenPayload(token) {
    if (!token || typeof token !== "string") return null;
    try {
      const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4)));
    } catch (error) {
      return null;
    }
  }

  // "<org>/<user>" lowercased from a session token, or null when it does not name both.
  function identityOf(token) {
    const payload = tokenPayload(token);
    if (!payload) return null;
    const user = String(payload.username || payload.user || "").toLowerCase();
    const org = String(payload.customer_id || payload.customerId || payload.org || "").toLowerCase();
    return user && org ? `${org}/${user}` : null;
  }

  const cacheKey = (identity) => (identity ? CACHE_PREFIX + identity : null);

  // What a cached or fetched list may hold: anything else (an older format, a damaged entry) is dropped, not shown.
  function cleanList(value) {
    if (!Array.isArray(value)) return null;
    return value.filter((p) => p && typeof p === "object" && p.id && typeof p.layout === "string" && Array.isArray(p.panes) && p.panes.length > 0);
  }

  function errorMessage(error) {
    const e = error || {};
    if (e.code === "name_taken" || e.code === "too_many_protocols") return e.message;
    if (e.code === "invalid_protocol") return (e.errors || []).join("; ") || "The protocol is not valid.";
    if (e.code === "stale" && e.protocols) return "The protocols changed in another window. The list was reloaded; try again.";
    if (e.code === "stale") return "This protocol changed in another window. Check it and try again.";
    if (e.status === 0) return "Could not reach the server. Try again.";
    if (e.status === 403) return "You do not have permission to do that.";
    if (e.status === 404) return "This server cannot store that protocol.";
    return "That did not work. Try again.";
  }

  const LOCAL_CACHE_KEY = `${CACHE_PREFIX}local`;

  // The local viewer's store: what the server would do for a personal protocol (id, scope, version, order), in this browser.
  function createLocalStore(opts) {
    const storage = () => (opts.storage !== undefined ? opts.storage : (typeof localStorage !== "undefined" ? localStorage : null)); // eslint-disable-line no-undef
    const listeners = [];
    let current = null;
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
    const set = (next) => {
      current = next;
      try {
        const stored = storage();
        if (stored) stored.setItem(LOCAL_CACHE_KEY, JSON.stringify(next));
      } catch (error) {
        /* blocked or full: kept for this page only */
      }
      listeners.forEach((listener) => {
        try {
          listener(next.slice());
        } catch (error) {
          console.warn("[hanging] protocol list listener failed", error);
        }
      });
      return next.slice();
    };
    const fail = (status, code, message) => Object.assign(new Error(message), { status, code, errors: null, protocol: null, protocols: null });
    const newId = () => `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const KEYS = ["name", "enabled", "auto", "match", "layout", "link", "panes", "screens", "fold"];
    const content = (input) => KEYS.reduce((out, k) => (input[k] !== undefined ? { ...out, [k]: input[k] } : out), {});
    return {
      load: () => Promise.resolve(list()),
      refresh: () => Promise.resolve(list()),
      list,
      save(protocol) {
        const all = list();
        const body = content(protocol || {});
        if (!body.name || typeof body.layout !== "string" || !Array.isArray(body.panes) || !body.panes.length) return Promise.reject(fail(400, "invalid_protocol", "The protocol is not valid."));
        if (all.some((p) => p.name === body.name)) return Promise.reject(fail(409, "name_taken", `A protocol named "${body.name}" already exists`));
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
        next[at] = { ...all[at], ...content(changes || {}), version: all[at].version + 1 };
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
      on: (listener) => listeners.push(listener),
    };
  }

  function createStore(options) {
    const opts = options || {};
    if (opts.local) return createLocalStore(opts);
    const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : LOAD_TIMEOUT_MS;
    const fetchFn = opts.fetchFn || ((...args) => fetch(...args)); // eslint-disable-line no-undef
    const apiHost = opts.apiHost || (() => getApiHost()); // eslint-disable-line no-undef
    const getToken = opts.getToken || (() => (typeof getStoredBearerToken === "function" ? getStoredBearerToken() : null)); // eslint-disable-line no-undef
    // The accessor itself can throw (blocked site data): only ever read inside readCache/writeCache's try.
    const storage = () => (opts.storage !== undefined ? opts.storage : (typeof localStorage !== "undefined" ? localStorage : null)); // eslint-disable-line no-undef
    const listeners = [];
    let current = [];
    // Bumped by every refresh asked and every change made here: a refresh's answer is applied only while it is the newest.
    let generation = 0;

    function readCache(key) {
      if (!key) return null;
      try {
        const stored = storage();
        const text = stored ? stored.getItem(key) : null;
        return text ? cleanList(JSON.parse(text)) : null;
      } catch (error) {
        return null;
      }
    }

    function writeCache(key, list) {
      if (!key) return;
      try {
        const stored = storage();
        if (stored) stored.setItem(key, JSON.stringify(list));
      } catch (error) {
        /* blocked or full: the next open asks the API */
      }
    }

    // A change made here (save, update, remove, reorder): newer than any refresh still on its way.
    function changed(key, list) {
      generation += 1;
      setList(key, list);
    }

    function setList(key, list) {
      current = list;
      writeCache(key, list);
      listeners.forEach((listener) => {
        try {
          listener(list.slice());
        } catch (error) {
          console.warn("[hanging] protocol list listener failed", error);
        }
      });
    }

    // -> { status, body }; a request that never reached the server is status 0. Never rejects.
    function call(method, suffix, data) {
      return Promise.resolve().then(() => {
        const token = getToken();
        const headers = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        const init = { method, headers, cache: "no-store" };
        if (data !== undefined) {
          headers["Content-Type"] = "application/json";
          init.body = JSON.stringify(data);
        }
        return fetchFn(`${apiHost()}/viewer/protocols${suffix || ""}`, init);
      }).then((res) => res.text().then((text) => {
        let body = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch (error) {
          body = null;
        }
        return { status: res.status, body };
      })).catch(() => ({ status: 0, body: null }));
    }

    const apiError = (res) => {
      const body = res.body || {};
      const error = new Error(body.message || body.error || `HTTP ${res.status}`);
      error.status = res.status;
      error.code = body.error || null;
      error.errors = body.errors || null;
      error.protocol = body.protocol || null;
      error.protocols = body.protocols || null;
      return error;
    };

    // The list from the API into the cache and list(). Resolves the list, or null when it could not be had.
    function refresh() {
      const key = cacheKey(identityOf(getToken()));
      const asked = ++generation;
      return call("GET").then((res) => {
        const list = res.status === 200 ? cleanList(res.body) : null;
        if (!list) {
          console.warn(`[hanging] protocols not loaded (HTTP ${res.status}): using ${current.length ? "the cached copy" : "the built-ins"}`);
          return null;
        }
        // A newer refresh or a change made here since this was asked: what is listed is newer than this answer.
        if (asked !== generation) return current.slice();
        setList(key, list);
        return list;
      });
    }

    function load() {
      const cached = readCache(cacheKey(identityOf(getToken())));
      const fetched = refresh();
      if (cached) {
        current = cached;
        return Promise.resolve(cached.slice());
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve([]), timeoutMs);
        fetched.then((list) => {
          clearTimeout(timer);
          resolve(list ? list.slice() : []);
        });
      });
    }

    // The list stays in the server's order (#1088: scope, then each group's order): an edit keeps its place, a new
    // protocol goes first in its scope, as the server ranks it.
    function replaced(protocol) {
      const key = cacheKey(identityOf(getToken()));
      const at = current.findIndex((p) => p.id === protocol.id);
      let next;
      if (at >= 0) {
        next = current.slice();
        next[at] = protocol;
      } else {
        const first = current.findIndex((p) => p.scope === protocol.scope);
        next = current.slice();
        next.splice(first >= 0 ? first : protocol.scope === "org" ? 0 : next.length, 0, protocol);
      }
      changed(key, next);
      return protocol;
    }

    function save(protocol) {
      return call("POST", "", protocol).then((res) => {
        if (res.status !== 201 || !res.body) throw apiError(res);
        return replaced(res.body);
      });
    }

    // changes: the members to change, with the `version` they were made on.
    function update(id, changes) {
      return call("PUT", `/${encodeURIComponent(id)}`, changes).then((res) => {
        if (res.status !== 200 || !res.body) {
          // Someone else's edit, or deleted elsewhere: what is listed is out of date.
          if (res.status === 409 || res.status === 404) refresh();
          throw apiError(res);
        }
        return replaced(res.body);
      });
    }

    function remove(id) {
      return call("DELETE", `/${encodeURIComponent(id)}`).then((res) => {
        // 404: it is gone already, which is what was asked for.
        if (res.status !== 204 && res.status !== 404) throw apiError(res);
        changed(cacheKey(identityOf(getToken())), current.filter((p) => p.id !== id));
      });
    }

    // The server answers the whole list in its new order; a 409 carries the current one.
    function reorder(scope, ids) {
      return call("PUT", "/order", { scope, ids }).then((res) => {
        const key = cacheKey(identityOf(getToken()));
        if (res.status !== 200 || !cleanList(res.body)) {
          const latest = res.status === 409 && res.body ? cleanList(res.body.protocols) : null;
          if (latest) changed(key, latest);
          throw apiError(res);
        }
        changed(key, cleanList(res.body));
        return current.slice();
      });
    }

    return {
      load,
      refresh,
      list: () => current.slice(),
      save,
      update,
      remove,
      reorder,
      on: (listener) => listeners.push(listener),
    };
  }

  return { createStore, identityOf, cacheKey, cleanList, errorMessage, CACHE_PREFIX, LOCAL_CACHE_KEY, LOAD_TIMEOUT_MS };
});
