/**
 * SessionEvents - session.on(name, fn) of the viewer's session (docs/viewer-host-contract.md section 8).
 *   on(name, fn) -> off    a name not in NAMES is named on the console: it never happens
 *   emit(name, detail)     a listener that throws doesn't stop the others
 *   close()                nothing is heard any more
 * Events carry UIDs and counts only, never names, IDs or descriptions.
 */
(function (DV) {
class SessionEvents {
  static NAMES = ["layout-changed"];

  constructor() {
    this._listeners = new Map();
  }

  on(name, fn) {
    if (typeof fn !== "function") throw new TypeError("session.on needs a function");
    if (!SessionEvents.NAMES.includes(name)) console.warn(`[viewer] there is no event "${name}"`);
    if (!this._listeners.has(name)) this._listeners.set(name, new Set());
    const own = { fn };
    this._listeners.get(name).add(own);
    return () => {
      const set = this._listeners.get(name);
      if (set) set.delete(own);
    };
  }

  emit(name, detail) {
    for (const { fn } of [...(this._listeners.get(name) || [])]) {
      try {
        fn(detail);
      } catch (error) {
        console.error(`[viewer] a listener of "${name}" failed:`, error);
      }
    }
  }

  close() {
    this._listeners.clear();
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { SessionEvents };

// What other files use.
Object.assign(DV, { SessionEvents });
})((globalThis.DV = globalThis.DV || {}));
