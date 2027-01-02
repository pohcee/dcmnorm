/**
 * SessionEvents - session.on(name, fn) of the viewer's session (docs/viewer-host-contract.md section 8).
 *   on(name, fn) -> off    a name not in NAMES is named on the console: it never happens
 *   emit(name, detail, { keep })
 *       each listener is called with a copy of its own, in a task of its own and in order: what it does, throws or takes
 *       long for is no part of what the viewer was doing. keep: the last one of each study is what a listener that comes
 *       later hears first (mount() resolves after the study was asked for); several that are added together hear what is
 *       kept in the order in which it happened
 *   forget(name, study)    a kept one is so no more
 *   forgetAll()            nothing is kept any more: another study is opened
 *   told()                 -> Promise: the listeners have been called with everything there was until now. One that was
 *                          closed meanwhile never resolves
 *   close()                nothing is heard any more
 * Events carry UIDs, counts and times only (a layout: the protocol's name too), never names, IDs or descriptions; but for
 * "protocols-changed", which has the protocols themselves, with the words that their rules look for.
 */
(function (DV) {
class SessionEvents {
  static NAMES = ["study-opening", "study-laid-out", "first-image", "layout-ready", "study-complete", "study-incomplete", "study-changed", "layout-changed", "windows-closed", "playback", "protocols-changed", "reading-changed", "use-recording-changed"];

  constructor() {
    this._listeners = new Map(); // name -> Set({fn})
    this._kept = new Map(); // name -> Map(study uid -> {at, detail})
    this._queue = []; // {own, set, name, detail, at}, by `at`
    this._at = 0; // how many events there have been
    this._timer = null;
    this._closed = false;
  }

  on(name, fn) {
    if (typeof fn !== "function") throw new TypeError("session.on needs a function");
    if (!SessionEvents.NAMES.includes(name)) console.warn(`[viewer] there is no event "${name}"`);
    if (this._closed) return () => {};
    if (!this._listeners.has(name)) this._listeners.set(name, new Set());
    const set = this._listeners.get(name);
    const own = { fn };
    set.add(own);
    for (const { at, detail } of (this._kept.get(name) || new Map()).values()) this._send({ own, set, name, detail, at });
    return () => {
      set.delete(own);
    };
  }

  emit(name, detail, { keep = false } = {}) {
    if (this._closed) return;
    const at = (this._at += 1);
    if (keep) {
      if (!this._kept.has(name)) this._kept.set(name, new Map());
      this._kept.get(name).delete(detail.study); // the latest one last
      this._kept.get(name).set(detail.study, { at, detail });
    }
    const set = this._listeners.get(name) || new Set();
    for (const own of set) this._send({ own, set, name, detail, at });
  }

  forget(name, study) {
    if (this._kept.has(name)) this._kept.get(name).delete(study);
  }

  forgetAll() {
    this._kept.clear();
  }

  told() {
    if (!this._queue.length) return Promise.resolve();
    return new Promise((resolve) => {
      const own = { fn: resolve };
      this._send({ own, set: new Set([own]), name: "told", detail: null, at: this._at });
    });
  }

  _send(call) {
    let end = this._queue.length;
    while (end > 0 && this._queue[end - 1].at > call.at) end -= 1;
    this._queue.splice(end, 0, call);
    if (this._timer === null) this._timer = setTimeout(() => this._next(), 0);
  }

  _next() {
    const { own, set, name, detail } = this._queue.shift();
    this._timer = this._queue.length ? setTimeout(() => this._next(), 0) : null;
    if (!set.has(own)) return;
    const failed = (error) => console.error(`[viewer] a listener of "${name}" failed:`, error);
    try {
      Promise.resolve(own.fn(structuredClone(detail))).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  // What is still queued is not told, but for the file of a use recording, which there is once, and a cine's stop ("playback" with playing false): a host that waits for it to
  // go on with its own work hears it also when the session closes while a cine plays (the panes are torn down first).
  close() {
    this._closed = true;
    this._queue = this._queue.filter((call) => (call.name === "playback" && call.detail && call.detail.playing === false) || (call.name === "use-recording-changed" && call.detail && call.detail.file));
    if (!this._queue.length) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._listeners.clear();
    this._kept.clear();
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { SessionEvents };

// What other files use.
Object.assign(DV, { SessionEvents });
})((globalThis.DV = globalThis.DV || {}));
