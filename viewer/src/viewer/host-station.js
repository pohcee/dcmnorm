/**
 * DVHostStation - the host's screens as the viewer uses them (docs/viewer-host-contract.md section 7, docs/viewer.md
 * "More than one screen"). The host places windows and remembers the station; this asks it, and never waits for ever or
 * throws because of it. What is in the windows is SurfaceManager's.
 *
 *   problem(station)           why it is not a HostStation; "" when it is one
 *   new HostStation(station, { timeoutMs })
 *     .screens() -> Promise<{ primary, viewers, late }>   never rejects. primary: the screen of role "primary", or one
 *                              with the id "main" when the host names none; viewers: those of role "viewer", in the
 *                              host's order. Any other role (a report's) is the host's own window, and left to it.
 *                              A host that doesn't answer within timeoutMs, or fails, has no other screens; `late` is
 *                              then a promise of its answer (null: none is coming)
 *     .open(screenId) -> Promise<{ window, state }>       never rejects; state "open", "blocked" (null) or "failed"
 *     .focus()                 brings the set to the front
 *     .onChanged(fn) -> off    the screens changed
 *   A screen: { id, role, mmPerPx (a number > 0, or null), bounds }
 *
 * Classic script (UMD: module.exports in node).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVHostStation = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const TIMEOUT_MS = 2000;
  const MAIN = Object.freeze({ id: "main", role: "primary", mmPerPx: null, bounds: null });

  function problem(station) {
    if (!station || typeof station !== "object") return "station must be a HostStation";
    const missing = ["screens", "openSurface"].filter((name) => typeof station[name] !== "function");
    return missing.length ? `station needs ${missing.join("() and ")}()` : "";
  }

  // The host's answer, as the viewer takes it. A screen without an id, or with one that was there already, is left out.
  function readScreens(list) {
    const seen = new Set();
    const screens = [];
    for (const given of Array.isArray(list) ? list : []) {
      const id = given && given.id != null ? String(given.id) : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const mmPerPx = Number(given.mmPerPx) > 0 ? Number(given.mmPerPx) : null;
      screens.push({ id, role: String(given.role || ""), mmPerPx, bounds: given.bounds || null });
    }
    return {
      primary: screens.find((s) => s.role === "primary") || MAIN,
      viewers: screens.filter((s) => s.role === "viewer"),
    };
  }

  const message = (error) => (error && error.message ? error.message : String(error));

  class HostStation {
    constructor(station, { timeoutMs = TIMEOUT_MS } = {}) {
      this.station = station;
      this.timeoutMs = timeoutMs;
    }

    async screens() {
      const answer = (async () => readScreens(await this.station.screens()))().catch((error) => {
        console.warn("[screens] the host could not say its screens:", message(error));
        return null;
      });
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve("late"), this.timeoutMs);
      });
      const got = await Promise.race([answer, timeout]);
      clearTimeout(timer);
      if (got === "late") return { ...readScreens([]), late: answer };
      return { ...(got || readScreens([])), late: null };
    }

    async open(screenId) {
      try {
        const win = await this.station.openSurface(screenId);
        return win ? { window: win, state: "open" } : { window: null, state: "blocked" };
      } catch (error) {
        console.warn("[screens] the host could not open a window:", message(error));
        return { window: null, state: "failed" };
      }
    }

    focus() {
      try {
        if (typeof this.station.focus === "function") this.station.focus();
      } catch (error) {
        console.warn("[screens] the host could not bring its windows to the front:", message(error));
      }
    }

    onChanged(fn) {
      if (typeof this.station.onScreensChanged !== "function") return () => {};
      const off = this.station.onScreensChanged(() => fn());
      return typeof off === "function" ? off : () => {};
    }
  }

  return { HostStation, problem, readScreens, MAIN };
});
