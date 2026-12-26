/**
 * Saved states: one patient's screens exactly as they were (src/extensions/saved-state.js makes and opens them), kept in
 * this browser under a name. A state names studies, series and images by their UIDs, so it is only good for them, and no
 * patient's name or number is in it but what the reader types as its name. An embedding host keeps them itself with
 * stores.states (src/config/stores.js), which has the same three methods.
 *
 * Global `DVSavedStates` (classic script); module.exports for node tests.
 *   createStore({ storage?, keep? }) -> { list(studyUids), save(state), remove(id) }: Promises. list: the states with one of
 *     those studies, the newest first; save: a new one, which gets its id, `name_taken` where one of its studies has that name
 *     (`isOnPage` in the answer: it is kept only while the page is there)
 *   keep: "page" reads those stored before and keeps what changes only while the page is there (persistence "none")
 *   cleanStates(value) -> those of a list that are states, or null
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVSavedStates = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const KEY = "dv-saved-states:local";
  const VERSION = 1;
  const MOST = 200; // the oldest go beyond that
  const PAGE_WRITTEN = new Map();
  // What a storage didn't take, for as long as the page is there: every study opened on it has a store of its own.
  const HELD = new WeakMap(); // storage (NONE for none) -> the states
  const NONE = {};

  const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
  function isState(value) {
    return isObject(value) && !!value.id && value.version === VERSION && typeof value.name === "string"
      && Array.isArray(value.studies) && value.studies.length > 0 && value.studies.every((uid) => typeof uid === "string")
      && Array.isArray(value.screens) && value.screens.length > 0
      && value.screens.every((screen) => isObject(screen) && Array.isArray(screen.panes) && screen.panes.every((pane) => pane === null || isObject(pane)));
  }
  const cleanStates = (value) => (Array.isArray(value) ? value.filter(isState) : null);
  const newestFirst = (a, b) => String(b.savedAt || "").localeCompare(String(a.savedAt || ""));
  const isOf = (studyUids) => (state) => state.studies.some((uid) => studyUids.includes(uid));

  function createStore({ storage, keep } = {}) {
    const stored = () => (storage !== undefined ? storage : typeof localStorage !== "undefined" ? localStorage : null); // eslint-disable-line no-undef
    const place = () => stored() || NONE;
    const read = () => {
      if (keep !== "page" && HELD.has(place())) return HELD.get(place());
      if (keep === "page" && PAGE_WRITTEN.has(KEY)) return PAGE_WRITTEN.get(KEY);
      try {
        return cleanStates(JSON.parse((stored() && stored().getItem(KEY)) || "[]")) || [];
      } catch (error) {
        return [];
      }
    };
    // -> whether it is there for good.
    const write = (list) => {
      if (keep === "page") {
        PAGE_WRITTEN.set(KEY, list);
        return false;
      }
      try {
        stored().setItem(KEY, JSON.stringify(list));
        HELD.delete(place());
        return true;
      } catch (error) {
        HELD.set(place(), list);
        return false;
      }
    };
    return {
      async list(studyUids) {
        return read().filter(isOf(studyUids || [])).sort(newestFirst);
      },
      async save(state) {
        const all = read();
        if (all.some((other) => other.name === state.name && isOf(state.studies)(other))) {
          throw Object.assign(new Error(`A saved state named "${state.name}" already exists`), { code: "name_taken", taken: state.name });
        }
        const saved = { ...state, id: `state-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` };
        if (!isState(saved)) throw new Error("the state is not valid");
        return write([saved, ...all].sort(newestFirst).slice(0, MOST)) ? saved : { ...saved, isOnPage: true };
      },
      async remove(id) {
        write(read().filter((state) => state.id !== id));
      },
    };
  }

  return { createStore, cleanStates, KEY };
});
