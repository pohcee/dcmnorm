/**
 * What changes in the reader's and the organisation's hanging protocols, told to the host: the session's "protocols-changed"
 * (docs/viewer.md "Stores"), whoever made the change and whichever store keeps them.
 *
 *   watch(store, emit) -> { store, close() }
 *     store: the same store, to be used in its place, so that what is changed here can be told from what comes from elsewhere
 *     emit({ source, protocols, added, updated, removed, reordered }): source "viewer" (done here: the reader in a dialog, or
 *       the host through session.hanging) or "store" (the store has another list now: another window, computer or
 *       application changed it); protocols: all there are now, in their order; the others: ids, and whether the order of those that stay is another
 *
 * Only a difference is told: a host that passes a change on, and is given the same back, isn't told again. The list that the viewer
 * starts with is no change, but what is done here before it has come is one.
 *
 * Global `DVProtocolChanges` (classic script); module.exports for node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVProtocolChanges = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // The same text for the same content, whatever the order of the members.
  const textOf = (value) => JSON.stringify(value, (key, held) => (held && typeof held === "object" && !Array.isArray(held)
    ? Object.fromEntries(Object.keys(held).sort().map((k) => [k, held[k]])) : held));

  function watch(store, emit) {
    const listNow = () => (store.list() || []).filter(Boolean);
    const snapshot = () => new Map(listNow().map((protocol) => [String(protocol.id), textOf(protocol)]));
    let known = snapshot();
    let isStarted = known.size > 0;
    let isClosed = false;
    let running = 0; // changes made here that have no answer yet: whose a difference is isn't known before
    const own = new Set(); // ids changed here since it was last told
    let isOwnOrder = false;

    function tell() {
      if (isClosed || running) return;
      const now = snapshot();
      const before = known;
      known = now;
      const difference = {
        added: [...now.keys()].filter((id) => !before.has(id)),
        updated: [...now.keys()].filter((id) => before.has(id) && before.get(id) !== now.get(id)),
        removed: [...before.keys()].filter((id) => !now.has(id)),
      };
      const stay = (from, other) => [...from.keys()].filter((id) => other.has(id)).join("\n");
      const isReordered = stay(before, now) !== stay(now, before);
      for (const source of ["viewer", "store"]) {
        const isOwn = source === "viewer";
        if (!isOwn && !isStarted) continue; // what there was before the viewer
        const part = Object.fromEntries(Object.entries(difference).map(([name, ids]) => [name, ids.filter((id) => own.has(id) === isOwn)]));
        const reordered = isReordered && isOwnOrder === isOwn;
        if (reordered || Object.values(part).some((ids) => ids.length)) emit({ source, protocols: structuredClone(listNow()), ...part, reordered });
      }
      own.clear();
      isOwnOrder = false;
    }

    async function change(run, note) {
      running += 1;
      try {
        const answer = await run();
        note(answer);
        return answer;
      } finally {
        running -= 1;
        tell();
      }
    }
    async function start(run) {
      const list = await run();
      tell();
      isStarted = true;
      return list;
    }

    const off = store.on(tell);
    return {
      store: {
        get hasOrg() { return store.hasOrg; },
        get accepts() { return store.accepts; },
        load: () => start(() => store.load()),
        refresh: () => start(() => store.refresh()),
        list: () => store.list(),
        save: (protocol) => change(() => store.save(protocol), (saved) => saved && own.add(String(saved.id))),
        update: (id, changes) => change(() => store.update(id, changes), () => own.add(String(id))),
        remove: (id) => change(() => store.remove(id), () => own.add(String(id))),
        reorder: (scope, ids) => change(() => store.reorder(scope, ids), () => { isOwnOrder = true; }),
        on: (listener) => store.on(listener),
      },
      close() {
        isClosed = true;
        if (typeof off === "function") off();
      },
    };
  }

  return { watch, textOf };
});
