// The viewer's save hooks: where the viewer hands what the user made to whoever keeps it. Each hook is a list of listeners:
//   DVHooks.add(name, fn) -> off()     add a listener (the sinks wiring does); off() removes it
//   DVHooks.call(name, ...args)        run every listener, each in its own try/catch: a throw is logged (one console.error)
//                                      and does not stop the others
//   DVHooks.onMeasurementsChanged(records)   src/viewer/measurement-save.js: the user's own measurements of the open study,
//                                            as working-set records (DVMeasurementSave.workspaceRecords()), on every change
//   DVHooks.onKeyImagesChanged(list)         src/viewer/key-images.js: the marked key images (KeyImages.items()), on every change
// A host may still assign its own function (DVHooks.onMeasurementsChanged = fn) any time: that replaces the one "assigned"
// listener and keeps the added ones; a function assigned before this script ran is adopted the same way. Reading the name
// gives the assigned function, else one that calls the whole list; chaining (const prev = DVHooks.onX; DVHooks.onX = r => {
// prev(r); mine(r); }) runs each listener once.
// Plain global (classic script, loaded before measurement-save.js and key-images.js); module.exports under node for tests.
(function (root) {
  const NAMES = ["onMeasurementsChanged", "onKeyImagesChanged"];
  const before = root.DVHooks && typeof root.DVHooks === "object" ? root.DVHooks : {};
  const added = {};
  const assigned = {};
  const dispatchers = {};
  const inAssigned = {}; // the assigned listener is running: a call made from inside it (a chained `prev(...)`) skips it
  const hooks = {};
  const originals = new WeakMap(); // wrapper -> the host's function

  // The assigned function runs with the flag set, however it is reached (from call(), or read back and called directly).
  function wrap(name, fn) {
    const wrapper = function (...args) {
      const was = inAssigned[name];
      inAssigned[name] = true;
      try {
        return fn.apply(this, args);
      } finally {
        inAssigned[name] = was;
      }
    };
    originals.set(wrapper, fn);
    return wrapper;
  }

  function call(name, ...args) {
    // From inside the assigned listener (a chained `prev(...)`) the list is already being run by the outer call.
    if (inAssigned[name]) return;
    const list = (added[name] || []).slice();
    if (typeof assigned[name] === "function") list.unshift(assigned[name]);
    for (const fn of list) {
      try {
        fn(...args);
      } catch (error) {
        if (typeof console !== "undefined") console.error("DVHooks." + name + " listener threw:", error);
      }
    }
  }

  function add(name, fn) {
    if (!NAMES.includes(name)) throw new TypeError("unknown hook " + name);
    if (typeof fn !== "function") throw new TypeError("DVHooks.add needs a function");
    (added[name] = added[name] || []).push(fn);
    return function off() {
      const list = added[name];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    };
  }

  Object.defineProperty(hooks, "add", { value: add, enumerable: true });
  Object.defineProperty(hooks, "call", { value: call, enumerable: true });
  for (const name of NAMES) {
    dispatchers[name] = function (...args) {
      call(name, ...args);
    };
    Object.defineProperty(hooks, name, {
      enumerable: true,
      get: () => (typeof assigned[name] === "function" ? assigned[name] : dispatchers[name]),
      set: (fn) => {
        // Assigning back what was read (the dispatcher) clears the assigned listener rather than calling itself.
        const own = originals.get(fn) || fn;
        assigned[name] = typeof own === "function" && own !== dispatchers[name] ? wrap(name, own) : null;
      },
    });
    if (typeof before[name] === "function") hooks[name] = before[name];
  }
  root.DVHooks = hooks;
  if (typeof module !== "undefined" && module.exports) module.exports = hooks;
})(typeof globalThis !== "undefined" ? globalThis : this);
