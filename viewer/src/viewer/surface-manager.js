/**
 * SurfaceManager - one viewer across several windows, owned by the viewer's page. When this viewer is the reading
 * station's primary window (dv-viewer-primary), it opens (or re-adopts, by name) one secondary window per secondary
 * screen (the surface page, a "surface") and renders panes into it through the same ViewportGrid, StudyStore and
 * RenderSocket: one study across all windows, nothing to synchronise.
 *
 *  - Adoption: DVReadingStation.openSurface(n) -> wait for the page's window.dvSurface -> copy this
 *    page's pane styles into it (pane CSS is inline in the viewer's page) -> grid.attachDocument (keyboard),
 *    source.watchActivity (idle timer) -> grid.addSurface with that screen's layout -> fill.
 *  - What a surface shows: the viewer's hanging plan for it
 *    (`hanging.screen(n)`: the layout and one assignment per pane; studies may mix on a screen, every prior assignment is
 *    checked for the same patient, a pending one is reserved until the prior is known). The plan's layout is applied when
 *    it changes (another protocol, the station resolved); the screen's own Layout menu wins until then. No `hanging`, or
 *    no plan for the screen: a 1x1 with the most recent prior of the same patient from the PID+DOB related search
 *    (secondary n gets the n-th most recent), else the current study's next series after the ones already on screen
 *    (planSurfaces). Thumbnail click/drag then changes any pane. Each surface gets its section's true-size calibration.
 *  - Toolbar on every screen: each surface gets a ToolbarMirror (src/viewer/toolbar-mirror.js) of
 *    this page's toolbar row with the patient details; its controls act through this page's toolbar,
 *    on a pane of that surface (onBeforeAction makes one active), and its Layout menu sets that
 *    surface's layout (setScreenLayout).
 *  - Safety: a surface only ever shows the current patient (isSamePatient, also enforced by the grid
 *    for every later thumbnail click/drop onto a surface pane), every surface shows the patient details
 *    (the mirrored toolbar row), and on pagehide every surface is blanked and its panes destroyed. The
 *    surface page also blanks itself (its own watchdog) when this page shows another study
 *    (window.dvViewerOwner), and closes itself when this window is closed.
 *  - Closing: a surface the user closed closes the whole set - _poll sees `closed` and calls
 *    onStationClose (viewer.html: closeAll, the dv-station broadcast, then this window). closeAll also
 *    runs when the main window ends the session. Surface windows are not closed between studies:
 *    the next viewer page (Read next, another study from the worklist) re-adopts them by name without a
 *    popup, and openSurface moves each back into its section; after a full close the next study opens
 *    them anew (it needs pop-ups allowed, as on the first open).
 *  - A blocked popup: a bar at the top of the viewer names the sections that could not open,
 *    with "Open screens" (one click opens every missing surface when pop-ups are allowed, else the
 *    first one, and the bar stays for the rest) and "How to allow". A window the user closed is not
 *    offered back (the set closed with it).
 *  - A primary window whose station does not resolve here (no window-management permission in this
 *    context, or the screens changed since the station was saved) gets a bar saying so, with "Allow
 *    window management" / "Reading station setup" - never a silent single window.
 *  - One console.info line per start with the decision (no PHI), so a report can be diagnosed.
 *  - The report window: a station with a `report`
 *    section gets the window `dv-report` (a host's report window page), opened
 *    (DVReadingStation.openReportWindow), re-adopted by name, blanked on pagehide, polled and closed with the
 *    secondary windows by the same rules. On adoption it gets the patient line and the owner study
 *    (setOwnerStudy; called again with the same study when its patient's details were corrected), then shows; its own watchdog blanks it when this page shows another study. The editor is
 *    the page's (R1-07): reportWindow is the ready window's dvReportWindow (mountEditor(opts)) or null, and
 *    onReportWindow(api) is called each time it becomes ready (first open, re-adoption, a reload). No station or
 *    no report section: reportWindow stays null and nothing else changes. `reporting: false` never opens it.
 *
 * Pure helpers are static (pickPriors, isSamePatient, planSurfaces, pollVerdict, barModel; decide with a station
 * object) for node tests (test/surface-manager.test.js).
 */
(function (DV, $) {
// hanging-protocol.js's in the page; under node its module.
const smRules = typeof DV.studyRefusal === "function" ? DV : require("./hanging-protocol.js");

class SurfaceManager {
  static SURFACE_PREFIX = "surface-";
  static READY_TIMEOUT_MS = 10000;
  static POLL_MS = 1000;

  // ---- pure ----

  // Prior studies of `currentStudy` from the related search (which includes the current study), most
  // recent first. A prior is dated on or before the current study; undated or later studies are not
  // priors and never go on a surface by default.
  static pickPriors(related, currentStudy) {
    const current = currentStudy || {};
    const currentKey = `${current.studyDate || ""}${current.studyTime || ""}`;
    return (related || [])
      .filter((s) => s && s.studyInstanceUID && s.studyInstanceUID !== current.studyInstanceUID)
      .filter((s) => /^\d{8}$/.test(String(s.studyDate || "")))
      .filter((s) => !current.studyDate || `${s.studyDate}${s.studyTime || ""}` <= currentKey)
      .sort((a, b) => `${b.studyDate}${b.studyTime || ""}`.localeCompare(`${a.studyDate}${a.studyTime || ""}`));
  }

  // The report window's patient line from a study's metadata: the viewer patient bar's items.
  static patientOf(metadata) {
    const m = metadata || {};
    return { name: m.PatientName || "", id: m.PatientID || "", sex: m.PatientSex || "", dob: m.PatientBirthDate || "", accession: m.AccessionNumber || "" };
  }

  // Same patient by the keys the related search matches on: PatientID and PatientBirthDate, both
  // present and equal. Anything less is "not provably the same patient" and is refused.
  static isSamePatient(a, b) {
    return smRules.isSamePatient(a, b);
  }

  // The patient whose study it is, in one line, for where another one might be taken for it.
  static patientLine(metadata, formatDate) {
    const m = metadata || {};
    const parts = [];
    const text = (value) => String(Array.isArray(value) ? value[0] : value == null ? "" : value).trim();
    if (text(m.PatientName)) parts.push(text(m.PatientName));
    if (text(m.PatientID)) parts.push(`ID: ${text(m.PatientID)}`);
    if (!parts.length) parts.push("This study has no patient name or ID");
    if (text(m.PatientBirthDate)) parts.push(`DOB: ${formatDate(text(m.PatientBirthDate))}`);
    return parts.join("   ");
  }

  // What each secondary shows. surfaces: [{ n, paneCount }] (n = 1..); priors: pickPriors() result;
  // nextSeriesIndex: the current study's first series not yet on the main grid; seriesCount: its total.
  // Secondary n gets priors[n - 1] (its series 0..paneCount-1), else the current study's next series,
  // continuing across such surfaces in screen order. -> Map n -> { kind: "prior"|"current", studyUid, seriesIndexes }
  static planSurfaces({ surfaces, priors, currentStudyUid, nextSeriesIndex, seriesCount }) {
    const plan = new Map();
    let next = Math.max(0, nextSeriesIndex || 0);
    (surfaces || []).slice().sort((a, b) => a.n - b.n).forEach((surface) => {
      const count = Math.max(1, surface.paneCount || 1);
      const prior = (priors || [])[surface.n - 1];
      if (prior) {
        plan.set(surface.n, { kind: "prior", studyUid: prior.studyInstanceUID, seriesIndexes: Array.from({ length: count }, (_, i) => i) });
        return;
      }
      const seriesIndexes = [];
      for (let i = 0; i < count && next < (seriesCount || 0); i++) seriesIndexes.push(next++);
      plan.set(surface.n, { kind: "current", studyUid: currentStudyUid, seriesIndexes });
    });
    return plan;
  }

  // What the owner's 1 s poll does with a surface it opened: { state, closed, sameDocument } ->
  // "close-station" (the user closed it: closing any viewer window closes the set), "readopt" (the user
  // reloaded it: a new surface page in the same window) or null. Only a surface that was opening or showing
  // counts; a blocked one never had a window.
  static pollVerdict({ state, closed, sameDocument }) {
    if (state !== "ready" && state !== "opening") return null;
    if (closed) return "close-station";
    if (state === "ready" && sameDocument === false) return "readopt";
    return null;
  }

  // Whether and how this window uses the reading station. station: DVReadingStation; win: this window.
  //   -> { primaryWindow, reason: "not-primary"|"unsupported"|"denied"|"no-permission"|"not-set-up"|"ok",
  //        resolved (a resolve() result or null), screens (live screen count), fingerprint (of the live
  //        screens, when they could be read) }
  static async decide(station, win) {
    const out = { primaryWindow: false, reason: "not-primary", resolved: null, screens: 0 };
    if (!station || !win || win.name !== station.PRIMARY_WINDOW) return out;
    out.primaryWindow = true;
    if (!station.isSupported()) return { ...out, reason: "unsupported" };
    const permission = await station.permissionState();
    if (permission === "denied") return { ...out, reason: "denied" };
    const screens = permission === "granted" ? await station.getScreens({ prompt: false }) : null;
    if (!screens || !screens.screens) return { ...out, reason: "no-permission" };
    const resolved = station.resolve(screens);
    const fingerprint = station.fingerprint ? station.fingerprint(screens.screens) : null;
    return { ...out, screens: screens.screens.length, fingerprint, resolved, reason: resolved ? "ok" : "not-set-up" };
  }

  // What the bar at the top of the viewer says. reason: decide()'s; missing: [{ name, state }] for the
  // surfaces not showing ("blocked" | "failed"; a closed one closes the set instead).
  // -> { kind, text, buttons: [...] } or null.
  // buttons: "open" | "howto" | "grant" | "setup".
  static barModel({ reason, missing }) {
    const list = (items) => {
      const names = items.map((s) => s.name);
      return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
    };
    const gone = (missing || []).filter((s) => s.state === "blocked" || s.state === "failed");
    if (gone.length) {
      const by = (state) => gone.filter((s) => s.state === state);
      const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1); // "the report window on ..." first
      const parts = [];
      if (by("blocked").length) parts.push(sentence(`${list(by("blocked"))} could not open: pop-ups are blocked for this site.`));
      if (by("failed").length) parts.push(sentence(`${list(by("failed"))} did not load.`));
      return { kind: "missing", text: parts.join(" "), buttons: by("blocked").length ? ["open", "howto"] : ["open"] };
    }
    if (reason === "no-permission") {
      return {
        kind: "unresolved",
        text: "The reading station is not used in this window: it may not see your screens (window management is not allowed here), so the viewer uses this window only.",
        buttons: ["grant", "setup"],
      };
    }
    if (reason === "denied") {
      return {
        kind: "unresolved",
        text: "The reading station is not used: window management is blocked for this site. Allow it in the site settings (the icon at the left of the address bar) and reload.",
        buttons: ["setup"],
      };
    }
    if (reason === "not-set-up") {
      return {
        kind: "unresolved",
        text: "The reading station is not set up for the current screens (they changed since it was saved), so the viewer uses this window only.",
        buttons: ["setup"],
      };
    }
    return null;
  }

  // ---- owner ----

  // onResolved(resolved): called when the station resolves only after "Allow window management" (the
  // viewer then applies the primary section's layout). onStationClose(reason): a surface was closed by the
  // user - the viewer closes every window of the set; without it only the surfaces are closed.
  // onReportWindow(api): the report window is ready for this page's study (mount the editor there).
  // reporting: false = never open the report window (reporting off for the org); default: open it when the
  // station has a report section.
  constructor({ grid, studyStore, source, station, win, onResolved, onStationClose, onReportWindow, reporting }) {
    this.grid = grid;
    this.studyStore = studyStore;
    this.source = source;
    this.station = station || (typeof window !== "undefined" ? window.DVReadingStation : null);
    this.win = win || window;
    this.doc = this.win.document;
    // n -> { n, entry (resolved station entry), id, window, api, doc, state, mirror }
    // state: "opening" | "ready" | "blocked" | "failed"
    this.surfaces = new Map();
    // The report window: { name, entry (resolved section), window, api, doc, state } or null.
    this.report = null;
    this.reporting = reporting !== false;
    this.onReportWindow = onReportWindow || null;
    this._reportWaiters = [];
    this.currentEntry = null;
    this.plan = null;
    this._planReady = null;
    this._pollTimer = null;
    this._stopped = true;
    this._bar = null;
    this._barHelp = false;
    this._barDismissed = null;
    this._decision = null;
    this._related = null;
    this.hanging = null;
    this.onResolved = onResolved || null;
    this.onStationClose = onStationClose || null;
    this._onPageHide = () => this.stop();
    this._onPageShow = (event) => {
      if (event.persisted && this._lastStart) this.start(this._lastStart);
    };
  }

  // Whether this page should drive surfaces at all: the reading station's primary window, in a
  // browser with the Window Management API.
  isEligible() {
    return !!(this.station && this.station.isSupported() && this.win.name === this.station.PRIMARY_WINDOW);
  }

  // entry: the current StudyEntry (loaded); related: a Promise of the related-study list (or null);
  // decision: a decide() result the page already has (else decided here, and onResolved hears of a resolved station, so
  // the viewer fits its protocol to it). hanging (optional): the viewer's
  // { screen(n) -> { layout, assignments } | null, apply(controller, assignment) -> Promise }.
  async start({ entry, related, decision, hanging }) {
    this._lastStart = { entry, related, hanging };
    this.hanging = hanging || null;
    if (!entry || !this.isEligible()) {
      this._settleReportWaiters(null);
      return;
    }
    this._stopped = false;
    this.currentEntry = entry;
    this._related = related;
    this._publishOwner();
    this.win.removeEventListener("pagehide", this._onPageHide);
    this.win.addEventListener("pagehide", this._onPageHide);
    this.win.removeEventListener("pageshow", this._onPageShow);
    this.win.addEventListener("pageshow", this._onPageShow);

    this.grid.surfaceStudyGuard = (candidate) => this._mayShow(candidate);

    const decided = decision || (await SurfaceManager.decide(this.station, this.win));
    if (this._stopped) return;
    this._decision = decided;
    if (!decision && decided.resolved && this.onResolved) {
      try {
        this.onResolved(decided.resolved);
      } catch (error) {
        console.warn("[surfaces] applying the station failed", error);
      }
    }
    if (!decided.resolved || (!decided.resolved.secondaries.length && !this._reportSection(decided.resolved))) {
      this._settleReportWaiters(null);
      this._renderBar();
      this._log();
      return;
    }
    this._openSurfaces(decided.resolved);
  }

  // The station's report section when this page opens a report window, else null.
  _reportSection(resolved) {
    return (this.reporting && resolved && resolved.report) || null;
  }

  _openSurfaces(resolved) {
    this.surfaces.clear();
    const reportSection = this._reportSection(resolved);
    this.report = reportSection ? { name: reportSection.name, entry: reportSection, window: null, api: null, doc: null, state: "opening" } : null;
    resolved.secondaries.forEach((section, i) => {
      const n = i + 1;
      this.surfaces.set(n, { n, entry: section, id: `${SurfaceManager.SURFACE_PREFIX}${n}`, state: "opening", window: null, api: null, doc: null, mirror: null });
    });
    const related = this._related;
    this._planReady = Promise.resolve(related).catch(() => null).then((list) => {
      if (this._stopped || !this.surfaces.size) return; // a report window only: nothing to plan
      this.plan = this._computePlan(list);
    });

    let opened = 0;
    for (const surface of this.surfaces.values()) {
      const w = this.station.openSurface(surface.n, surface.entry);
      if (!w) {
        surface.state = "blocked";
        continue;
      }
      opened += 1;
      this._adopt(surface, w);
    }
    if (this.report) {
      const w = this.station.openReportWindow ? this.station.openReportWindow(this.report.entry) : null;
      if (!w) this.report.state = "blocked";
      else {
        opened += 1;
        this._adoptReport(w);
      }
    }
    // A new popup takes the focus; the reading bar and toolbar are here.
    if (opened) {
      try {
        this.win.focus();
      } catch (error) {
        /* best effort */
      }
    }
    if (!this.report || this.report.state !== "opening") this._settleReportWaiters(null);
    this._renderBar();
    this._log();
    if (this._pollTimer) this.win.clearInterval(this._pollTimer);
    this._pollTimer = this.win.setInterval(() => this._poll(), SurfaceManager.POLL_MS);
  }

  // One line per decision for support (no patient data): why this window does or does not drive screens.
  // fp = the live screens' fingerprint, saved = the fingerprints this browser has a station for.
  _log() {
    const d = this._decision || {};
    const r = d.resolved;
    const states = Array.from(this.surfaces.values()).map((s) => s.state);
    const count = (state) => states.filter((x) => x === state).length;
    let saved = "?";
    try {
      saved = Object.keys(this.station.load().stations).join(",") || "none";
    } catch (error) {
      /* storage blocked */
    }
    console.info(
      `[station] primary window: eligible=${this.isEligible()} resolved=${!!r} reason=${d.reason || "?"} screens=${d.screens || 0} fp=${d.fingerprint || "-"} saved=${saved}` +
        ` sections=${r ? `[${this.station.summary(r)}]` : "-"} secondaries=${this.surfaces.size} opened=${this.surfaces.size - count("blocked")} blocked=${count("blocked")}` +
        ` report=${this.report ? this.report.state : "-"}`
    );
  }

  // pagehide: blank every surface ("Loading next study..."; the surface's own watchdog closes it if
  // this window is really closing) and destroy its panes and toolbar copy. pagehide cannot tell a
  // close from a navigation, so nothing is closed or broadcast here: windows stay open for the next
  // viewer page to re-adopt.
  stop() {
    if (this._stopped) return;
    this._stopped = true;
    if (this._pollTimer) this.win.clearInterval(this._pollTimer);
    this._pollTimer = null;
    for (const surface of this.surfaces.values()) {
      if (surface.api) {
        try {
          surface.api.blank("Loading next study...");
        } catch (error) {
          /* window already gone */
        }
      }
      this._release(surface);
    }
    this.surfaces.clear();
    // The report window: blanked (patient line cleared) until the next viewer page adopts it again.
    if (this.report) {
      if (this.report.api) {
        try {
          this.report.api.blank("Loading next study...");
        } catch (error) {
          /* window already gone */
        }
      }
      this._releaseReport();
      this.report = null;
    }
    this._settleReportWaiters(null);
    this.plan = null;
    this.grid.surfaceStudyGuard = null;
    try {
      this.win.dvViewerOwner = null;
    } catch (error) {
      /* best effort */
    }
    if (this._bar) this._bar.remove();
    this._bar = null;
  }

  // The surfaces' watchdog reads this: it must name the study this page is showing right now.
  // surfaceWindows(): the open secondary windows, for the main window to bring the whole set to the front
  // when it opens the next study (DVReadingStation.focusStationWindows).
  _publishOwner() {
    const self = this;
    this.win.dvViewerOwner = {
      studyUid: this.currentEntry.studyInstanceUID,
      get surfaces() {
        return Array.from(self.surfaces.values()).map((s) => ({ n: s.n, state: s.state, layout: s.hungLayout || null }));
      },
      // The report window is part of the set: it comes to the front with the secondaries.
      surfaceWindows() {
        const windows = Array.from(self.surfaces.values()).map((s) => s.window);
        if (self.report) windows.push(self.report.window);
        return windows.filter((w) => {
          try {
            return !!w && !w.closed;
          } catch (error) {
            return false;
          }
        });
      },
    };
  }

  _mayShow(candidate) {
    if (!candidate || !this.currentEntry) return false;
    return smRules.studyRefusal(this.source, this.currentEntry, candidate) === "";
  }

  _computePlan(related) {
    const m = this.currentEntry.metadata || {};
    const priors = SurfaceManager.pickPriors(related, {
      studyInstanceUID: this.currentEntry.studyInstanceUID,
      studyDate: m.StudyDate || "",
      studyTime: m.StudyTime || "",
    });
    const main = this.grid.surfaceControllers(DV.ViewportGrid.MAIN_SURFACE);
    let next = main.length;
    main.forEach((c) => {
      if (c.studyEntry === this.currentEntry && c.seriesIndex >= 0) next = Math.max(next, c.seriesIndex + 1);
    });
    return SurfaceManager.planSurfaces({
      surfaces: Array.from(this.surfaces.values()).map((s) => ({ n: s.n, paneCount: 1 })),
      priors,
      currentStudyUid: this.currentEntry.studyInstanceUID,
      nextSeriesIndex: next,
      seriesCount: this.currentEntry.seriesList.length,
    });
  }

  // The surface page may still be loading (a new window navigating from about:blank) - wait, bounded.
  // key: the page's API global (dvSurface; dvReportWindow for the report window).
  _waitForSurface(w, key = "dvSurface") {
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const tick = () => {
        let api = null;
        try {
          if (w.closed) return resolve(null);
          if (w.document && w.document.readyState !== "loading" && w[key] && w[key].version >= 1) api = w[key];
        } catch (error) {
          api = null; // mid-navigation
        }
        if (api) return resolve(api);
        if (this._stopped || Date.now() - startedAt > SurfaceManager.READY_TIMEOUT_MS) return resolve(null);
        this.win.setTimeout(tick, 100);
      };
      tick();
    });
  }

  async _adopt(surface, w) {
    surface.state = "opening";
    surface.window = w;
    const api = await this._waitForSurface(w);
    if (this._stopped || this.surfaces.get(surface.n) !== surface || surface.window !== w || surface.state !== "opening") return;
    if (!api) {
      surface.state = "failed";
      this._renderBar();
      return;
    }
    const doc = w.document;
    try {
      api.blank("Loading...");
      if (api.adopt) api.adopt(this.win);
      // Panes a previous viewer page left behind (it crashed before its pagehide teardown).
      $(api.container).empty();
      this._copyStyles(doc);
    } catch (error) {
      console.warn("[surfaces] could not prepare screen", surface.n, error);
      surface.state = "failed";
      this._renderBar();
      return;
    }
    surface.api = api;
    surface.doc = doc;
    this.grid.attachDocument(doc);
    this.source.watchActivity(w);
    this._mirror(surface);
    surface.state = "ready";
    this._renderBar();
    this._focusSet(surface);

    // A hanging plan does not wait for the related search: what waits for it is reserved.
    if (!this._hungPlanFor(surface)) {
      await this._planReady;
      if (this._stopped || surface.state !== "ready" || surface.api !== api) return;
    }
    await this._fill(surface);
  }

  // The hanging plan for this screen: { layout, assignments } or null (no `hanging`, or nothing planned for it). A layout
  // the grid does not know is 1x1.
  _hungPlanFor(surface) {
    const planned = this.hanging && typeof this.hanging.screen === "function" ? this.hanging.screen(surface.n) : null;
    if (!planned || !Array.isArray(planned.assignments)) return null;
    return { layout: DV.ViewportGrid.PANE_COUNT_BY_LAYOUT[planned.layout] ? planned.layout : "1x1", assignments: planned.assignments };
  }

  // The plan's assignments once they may go on this screen, or null when it went away meanwhile. Every study a prior
  // assignment names is loaded and checked (_mayShow, as _fill's fallback does): a pane whose study this page may not show
  // here is left empty.
  async _hungPanes(surface, planned) {
    const uids = [...new Set(planned.assignments.filter((a) => a && a.study === "prior" && a.studyUid).map((a) => a.studyUid))];
    const refused = new Set();
    for (const uid of uids) {
      let entry = null;
      try {
        entry = await this.studyStore.getOrLoadStudy(uid);
      } catch (error) {
        console.warn("[surfaces] prior study failed to load", error && error.message ? error.message : error);
      }
      if (this._stopped || surface.state !== "ready") return null;
      if (entry && !this._mayShow(entry)) {
        console.warn("[surfaces] refused a prior of another patient on screen", surface.n);
        refused.add(uid);
      }
    }
    return planned.assignments.map((a) => (a && a.study === "prior" && refused.has(a.studyUid) ? { empty: true } : a));
  }

  // A surface whose window the user just closed is still "ready" until _poll sees it (up to POLL_MS): nothing goes there.
  _surfaceGone(surface) {
    try {
      return !surface.window || surface.window.closed;
    } catch (error) {
      return true;
    }
  }

  _applyHungPanes(surface, panes, { reservedOnly = false } = {}) {
    if (this._surfaceGone(surface)) return;
    this.grid.surfaceControllers(surface.id).forEach((controller, i) => {
      if (!panes[i] || (reservedOnly && (!controller.isReserved || controller.userAssigned))) return;
      this.hanging.apply(controller, panes[i]).catch((error) => {
        console.warn("[surfaces] series failed to load on screen", surface.n, error && error.message ? error.message : error);
      });
    });
  }

  // The viewer's plan changed: the prior is known (reservedOnly: only what still waits for it), the reader picked a
  // protocol, or the station resolved. A plan with another layout than the one last applied lays the screen out again
  // (and then fills every pane). A screen not filled yet takes the plan when it fills.
  async hangingChanged({ reservedOnly = false } = {}) {
    if (this._stopped || !this.hanging) return;
    for (const surface of this.surfaces.values()) {
      if (surface.state !== "ready" || !surface.filledWith) continue;
      const planned = this._hungPlanFor(surface);
      if (!planned) continue;
      const panes = await this._hungPanes(surface, planned);
      if (!panes || surface.state !== "ready" || !surface.filledWith || this._surfaceGone(surface)) continue;
      let onlyReserved = reservedOnly;
      if (planned.layout !== surface.hungLayout) {
        this.grid.setSurfaceLayout(surface.id, planned.layout, { autoFill: false });
        surface.hungLayout = planned.layout;
        onlyReserved = false;
      }
      this._applyHungPanes(surface, panes, { reservedOnly: onlyReserved });
    }
  }

  async _fill(surface) {
    const calibration = surface.entry && Number(surface.entry.mmPerPx) > 0 ? Number(surface.entry.mmPerPx) : null;
    const hung = this._hungPlanFor(surface);
    if (hung) {
      const panes = await this._hungPanes(surface, hung);
      // Closed while the priors loaded: panes made in its gone document throw (jQuery reads defaultView.opener).
      if (!panes || this._surfaceGone(surface)) return;
      surface.filledWith = this.currentEntry;
      this.grid.setSurfaceCalibration(surface.id, calibration);
      this.grid.addSurface(surface.id, surface.api.container, hung.layout);
      surface.hungLayout = hung.layout;
      this._setOwnerStudy(surface);
      surface.api.unblank();
      this._applyHungPanes(surface, panes);
      return;
    }
    const planned = (this.plan && this.plan.get(surface.n)) || { kind: "current", studyUid: this.currentEntry.studyInstanceUID, seriesIndexes: [] };
    let entry = this.currentEntry;
    let seriesIndexes = planned.seriesIndexes;
    if (planned.kind === "prior") {
      try {
        entry = await this.studyStore.getOrLoadStudy(planned.studyUid);
      } catch (error) {
        console.warn("[surfaces] prior study failed to load", error && error.message ? error.message : error);
        entry = null;
      }
      if (!entry || !this._mayShow(entry)) {
        // Never expected (priors come from the PID+DOB search), but a surface must not show it.
        if (entry) console.warn("[surfaces] refused a prior of another patient on screen", surface.n);
        entry = this.currentEntry;
        seriesIndexes = [];
      }
      if (this._stopped || surface.state !== "ready") return;
    }
    if (this._surfaceGone(surface)) return; // closed since it was adopted, see above
    surface.filledWith = entry;
    this.grid.setSurfaceCalibration(surface.id, calibration);
    this.grid.addSurface(surface.id, surface.api.container, "1x1");
    surface.hungLayout = null;
    this._setOwnerStudy(surface);
    surface.api.unblank();
    const panes = this.grid.surfaceControllers(surface.id);
    panes.forEach((controller, i) => {
      const seriesIndex = seriesIndexes[i];
      if (seriesIndex == null || !entry.seriesList[seriesIndex]) return;
      this.grid.activateSeriesInPane(this.grid.controllers.indexOf(controller), entry.studyInstanceUID, seriesIndex, undefined, { source: "protocol", prefetch: planned.kind === "prior" ? "series" : undefined }).catch((error) => {
        console.warn("[surfaces] series failed to load on screen", surface.n, error && error.message ? error.message : error);
      });
    });
  }

  // A study's series list was rebuilt (StudyStore.reloadStudyMetadata): the cached plan's indexes follow their series by
  // the store's seriesRemap (old index -> new, -1 gone: that cell is left empty).
  remapStudySeries(studyUid, seriesRemap) {
    if (!this.plan || !Array.isArray(seriesRemap)) return;
    for (const planned of this.plan.values()) {
      if (planned.studyUid !== studyUid) continue;
      planned.seriesIndexes = planned.seriesIndexes.map((index) => {
        const moved = Number.isInteger(index) && index >= 0 && index < seriesRemap.length ? seriesRemap[index] : -1;
        return moved >= 0 ? moved : null;
      });
    }
  }

  // Tells the surface page's watchdog which owner study it now shows.
  _setOwnerStudy(surface) {
    const uid = this.currentEntry.studyInstanceUID;
    try {
      if (typeof surface.api.setOwnerStudy === "function") surface.api.setOwnerStudy(uid);
      // A surface page from before (still open across a release) knows only setBanner.
      else if (typeof surface.api.setBanner === "function") surface.api.setBanner({ ownerStudyUid: uid, studies: [] });
    } catch (error) {
      /* closed in between; _poll handles it */
    }
  }

  // This page's toolbar row with the patient details, live on the surface (src/viewer/toolbar-mirror.js).
  _mirror(surface) {
    if (surface.mirror) surface.mirror.destroy();
    surface.mirror = null;
    const api = surface.api;
    if (typeof DV.ToolbarMirror === "undefined" || !api || !api.toolbar || !api.tools) return;
    try {
      surface.mirror = new DV.ToolbarMirror({
        ownerDoc: this.doc,
        surfaceWin: surface.window,
        slots: { toolbar: api.toolbar, tools: api.tools },
        onLayout: (layout) => this.setScreenLayout(surface.n, layout),
        onBeforeAction: () => this.activateOn(surface.n),
      });
    } catch (error) {
      console.warn("[surfaces] toolbar on screen failed", surface.n, error && error.message ? error.message : error);
      surface.mirror = null;
    }
  }

  // A toolbar on a secondary screen acts on what that screen shows: when the active pane is on another
  // window, the surface's first pane becomes the active one before the control acts. The primary's own toolbar
  // keeps acting on the active pane wherever it is.
  activateOn(n) {
    const surface = this.surfaces.get(n);
    if (!surface || surface.state !== "ready") return;
    const active = this.grid.activeController;
    if (active && active.surfaceId === surface.id) return;
    const first = this.grid.surfaceControllers(surface.id)[0];
    const index = first ? this.grid.controllers.indexOf(first) : -1;
    if (index >= 0) this.grid.setActiveIndex(index);
  }

  // The Layout menu of a secondary screen's toolbar: that screen's panes only (never the main grid). Panes it
  // adds follow what its first pane shows, by the main grid's rule (ViewportGrid.nextSeriesForNewPane).
  setScreenLayout(n, layout) {
    const surface = this.surfaces.get(n);
    if (!surface || surface.state !== "ready" || !DV.ViewportGrid.PANE_COUNT_BY_LAYOUT[layout]) return;
    const before = this.grid.surfaceControllers(surface.id);
    this.grid.setSurfaceLayout(surface.id, layout);
    const panes = this.grid.surfaceControllers(surface.id);
    const first = panes[0];
    if (!first || !first.studyEntry || first.seriesIndex < 0) return;
    // Every window's panes count as shown: a series is not repeated on another screen.
    const occupied = this.grid.seriesOnPanes(this.grid.controllers, first.studyEntry);
    panes.forEach((controller) => {
      if (before.includes(controller) || controller.studyEntry) return;
      const seriesIndex = DV.ViewportGrid.nextSeriesForNewPane(first.studyEntry.seriesList, first.seriesIndex, occupied);
      if (seriesIndex < 0) return;
      occupied.add(seriesIndex);
      this.grid.activateSeriesInPane(this.grid.controllers.indexOf(controller), first.studyEntry.studyInstanceUID, seriesIndex, undefined, { source: "protocol" }).catch((error) => {
        console.warn("[surfaces] series failed to load on screen", n, error && error.message ? error.message : error);
      });
    });
  }

  // Brings a re-adopted surface to the front, then this window, so the whole set is visible after the next
  // study loads. Best effort: Chrome may ignore focus without a user gesture; the main window's open
  // path (DVReadingStation.focusStationWindows, within the click) is the one that must work.
  _focusSet(surface) {
    try {
      if (surface.window && !surface.window.closed) surface.window.focus();
      this.win.focus();
    } catch (error) {
      /* best effort */
    }
  }

  // Once per surface document: the viewer's stylesheets (the ones in DV.root, not the page's own) the surface page does
  // not already link, before the surface's own style node. Every rule of them is for what is in a .dv-viewer element
  // (scripts/build-css.mjs), so a surface's body gets that class. Re-copied only when they differ (a new viewer
  // version). The report window's page is the report's own: { anchorId: "report-style", panes: false }, and no class.
  _copyStyles(doc, { anchorId = "surface-style", panes = true } = {}) {
    const nodes = Array.from(DV.root.querySelectorAll("link[rel=stylesheet]"));
    const signature = nodes.map((node) => node.href).join(" ");
    const root = doc.documentElement;
    if (root.getAttribute("data-dv-owner-styles") === signature) return;
    doc.querySelectorAll("[data-dv-owner-style]").forEach((node) => node.remove());
    const anchor = doc.getElementById(anchorId);
    const linked = new Set(Array.from(doc.querySelectorAll("link[rel=stylesheet]")).map((l) => l.href));
    nodes.forEach((node) => {
      if (linked.has(node.href)) return;
      const copy = doc.createElement("link");
      copy.rel = "stylesheet";
      copy.href = node.href;
      copy.setAttribute("data-dv-owner-style", "");
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(copy, anchor);
      else doc.head.appendChild(copy);
    });
    if (panes) {
      doc.body.classList.add("dv-viewer");
      root.style.height = "100%"; // the body's, which is as large as what it is in (viewer.css)
    }
    root.setAttribute("data-dv-owner-styles", signature);
  }

  _release(surface) {
    if (surface.mirror) {
      try {
        surface.mirror.destroy();
      } catch (error) {
        /* window gone */
      }
      surface.mirror = null;
    }
    try {
      this.grid.removeSurface(surface.id);
    } catch (error) {
      console.warn("[surfaces] pane teardown", error && error.message ? error.message : error);
    }
    if (surface.doc) this.grid.detachDocument(surface.doc);
    if (surface.window) {
      try {
        this.source.unwatchActivity(surface.window);
      } catch (error) {
        /* window gone */
      }
    }
    try {
      this.grid.setSurfaceCalibration(surface.id, null);
    } catch (error) {
      /* best effort */
    }
    surface.api = null;
    surface.doc = null;
    surface.filledWith = null;
    surface.hungLayout = null;
  }

  // Every second: a surface the user closed closes the whole set; one the user reloaded (a new
  // surface page in the same window) is adopted again.
  _poll() {
    if (this._stopped) return;
    for (const surface of this.surfaces.values()) {
      const w = surface.window;
      let closed = false;
      let sameDocument = true;
      try {
        closed = !w || w.closed === true;
        sameDocument = closed || surface.state !== "ready" || w.document === surface.doc;
      } catch (error) {
        closed = true; // navigated to another origin: treat as gone
      }
      const verdict = SurfaceManager.pollVerdict({ state: surface.state, closed, sameDocument });
      if (verdict === "close-station") {
        this._closeStation("surface-closed");
        return;
      }
      if (verdict === "readopt") {
        this._release(surface);
        this._adopt(surface, w);
      }
    }
    const report = this.report;
    if (report) {
      const w = report.window;
      let closed = false;
      let sameDocument = true;
      try {
        closed = !w || w.closed === true;
        sameDocument = closed || report.state !== "ready" || w.document === report.doc;
      } catch (error) {
        closed = true;
      }
      const verdict = SurfaceManager.pollVerdict({ state: report.state, closed, sameDocument });
      if (verdict === "close-station") {
        this._closeStation("report-closed");
        return;
      }
      if (verdict === "readopt") {
        this._releaseReport();
        this._adoptReport(w);
      }
    }
  }

  // ---- report window ----

  // The report window's dvReportWindow ({ host, mountEditor(opts), unmountEditor, setOwnerStudy, blank, unblank,
  // adopt, studyUid, editor, version }) once it shows this page's study, else null (no report section, blocked,
  // still opening, closed, or this page stopped).
  reportWindow() {
    const report = this.report;
    if (this._stopped || !report || report.state !== "ready" || !report.api) return null;
    try {
      if (!report.window || report.window.closed) return null;
    } catch (error) {
      return null;
    }
    return report.api;
  }

  // The study's metadata was read again: the report window's patient line says what it says now.
  patientChanged(entry) {
    if (!this.currentEntry || !entry || entry.studyInstanceUID !== this.currentEntry.studyInstanceUID) return;
    const api = this.reportWindow(); // one that is still opening takes the line from currentEntry
    if (api) api.setOwnerStudy(entry.studyInstanceUID, SurfaceManager.patientOf(entry.metadata));
  }

  // reportWindow() as soon as it is ready; null when there is none (or it failed / was blocked / this page
  // stopped). Resolves at once when it is already decided.
  reportWindowReady() {
    const ready = this.reportWindow();
    if (ready) return Promise.resolve(ready);
    // Still deciding (start() has not opened the windows yet) or opening: wait; otherwise there is none.
    const deciding = (!this._lastStart || !this._stopped) && !this.report && !this._decision && this.isEligible();
    const opening = !this._stopped && this.report && this.report.state === "opening";
    if (deciding || opening) return new Promise((resolve) => this._reportWaiters.push(resolve));
    return Promise.resolve(null);
  }

  _settleReportWaiters(api) {
    const waiters = this._reportWaiters;
    this._reportWaiters = [];
    waiters.forEach((resolve) => resolve(api));
  }

  async _adoptReport(w) {
    const report = this.report;
    if (!report) return;
    report.state = "opening";
    report.window = w;
    const api = await this._waitForSurface(w, "dvReportWindow");
    if (this._stopped || this.report !== report || report.window !== w || report.state !== "opening") return;
    if (!api) {
      report.state = "failed";
      this._settleReportWaiters(null);
      this._renderBar();
      return;
    }
    try {
      // Blank first: nothing of a previous study shows while it is prepared.
      api.blank("Loading...");
      if (api.adopt) api.adopt(this.win);
      this._copyStyles(w.document, { anchorId: "report-style", panes: false });
      api.setOwnerStudy(this.currentEntry.studyInstanceUID, SurfaceManager.patientOf(this.currentEntry.metadata));
      api.unblank();
    } catch (error) {
      console.warn("[surfaces] could not prepare the report window", error);
      report.state = "failed";
      this._settleReportWaiters(null);
      this._renderBar();
      return;
    }
    report.api = api;
    report.doc = w.document;
    // Typing and dictating a report is activity: the render socket must not idle out meanwhile.
    this.source.watchActivity(w);
    report.state = "ready";
    this._renderBar();
    this._focusSet(report);
    this._settleReportWaiters(api);
    if (this.onReportWindow) {
      try {
        this.onReportWindow(api);
      } catch (error) {
        console.warn("[surfaces] report window handler failed", error && error.message ? error.message : error);
      }
    }
  }

  _releaseReport() {
    const report = this.report;
    if (!report) return;
    if (report.window) {
      try {
        this.source.unwatchActivity(report.window);
      } catch (error) {
        /* window gone */
      }
    }
    report.api = null;
    report.doc = null;
  }

  // A viewer window of the set was closed: close them all (viewer.html's onStationClose also closes this
  // window and broadcasts on dv-station); without a handler, at least the surfaces.
  _closeStation(reason) {
    if (this.onStationClose) {
      try {
        this.onStationClose(reason);
        return;
      } catch (error) {
        console.warn("[surfaces] closing the reading station failed", error);
      }
    }
    this.closeAll();
  }

  // "Open screens" (a click): every surface that is not showing. With pop-ups allowed they all open; else
  // the click opens the first and the rest stay in the bar for the next click.
  openScreens() {
    if (this._stopped) return;
    for (const surface of this.surfaces.values()) {
      if (surface.state !== "blocked" && surface.state !== "failed") continue;
      const w = this.station.openSurface(surface.n, surface.entry);
      if (!w) {
        surface.state = "blocked";
        break;
      }
      this._adopt(surface, w);
    }
    const report = this.report;
    if (report && (report.state === "blocked" || report.state === "failed") && !Array.from(this.surfaces.values()).some((s) => s.state === "blocked")) {
      const w = this.station.openReportWindow(report.entry);
      if (!w) report.state = "blocked";
      else this._adoptReport(w);
    }
    this._renderBar();
  }

  // The viewer closes on a page that goes on: stop, and no longer come back with the page.
  close() {
    this.stop();
    this.win.removeEventListener("pagehide", this._onPageHide);
    this.win.removeEventListener("pageshow", this._onPageShow);
  }

  // Close every surface window this page holds, then stop: the main window ends the session (logout,
  // org switch), or a window of the set was closed. The surfaces also hear the dv-station broadcast.
  closeAll() {
    const windows = [...Array.from(this.surfaces.values()).map((s) => s.window), this.report && this.report.window].filter(Boolean);
    this.stop();
    windows.forEach((w) => {
      try {
        if (!w.closed) w.close();
      } catch (error) {
        /* already gone */
      }
    });
  }

  // "Allow window management" (a click in this window): asks for the permission, then uses the station.
  async grantWindowManagement() {
    try {
      await this.station.getScreens({ prompt: true });
    } catch (error) {
      /* the decision below says what is still missing */
    }
    const decision = await SurfaceManager.decide(this.station, this.win);
    if (this._stopped) return;
    this._decision = decision;
    this._barDismissed = null;
    if (decision.resolved && this.onResolved) {
      try {
        this.onResolved(decision.resolved);
      } catch (error) {
        console.warn("[surfaces] applying the station failed", error);
      }
    }
    if (decision.resolved && (decision.resolved.secondaries.length || this._reportSection(decision.resolved))) this._openSurfaces(decision.resolved);
    else {
      this._renderBar();
      this._log();
    }
  }

  // "Reading station setup": in the main window (the worklist that opened this viewer) when it can be
  // reached, else a new worklist tab that opens the dialog itself (#reading-station).
  openSetup() {
    const worklist = this.station.mainWindowFor ? this.station.mainWindowFor(this.win) : null;
    try {
      if (worklist && typeof worklist.openReadingStationSetup === "function") {
        worklist.focus();
        worklist.openReadingStationSetup();
        return;
      }
    } catch (error) {
      /* another origin or closed: open a new one */
    }
    this.win.open("/portal/index.html#reading-station", "_blank");
  }

  // The bar at the top of the viewer: screens that are not showing (blocked or failed) or a
  // station that does not resolve in this window (SurfaceManager.barModel). Dismissable until the
  // message changes.
  _renderBar() {
    if (this._stopped) return;
    const missing = Array.from(this.surfaces.values()).map((s) => ({ name: (s.entry && s.entry.name) || `Screen ${s.n}`, state: s.state }));
    if (this.report) missing.push({ name: `the report window on ${this.report.name || "its screen"}`, state: this.report.state });
    const model = SurfaceManager.barModel({ reason: this._decision && this._decision.reason, missing });
    if (!model || this._barDismissed === model.text) {
      if (this._bar) this._bar.remove();
      this._bar = null;
      return;
    }
    if (!this._bar) {
      this._bar = this.doc.createElement("div");
      this._bar.className = "surface-bar";
      this._bar.setAttribute("role", "alert");
      const layer = DV.layerOf(this.doc);
      (layer.querySelector(".viewer-shell") || layer).prepend(this._bar); // a row of its own: it covers nothing
    }
    const bar = this._bar;
    bar.setAttribute("data-kind", model.kind);
    bar.innerHTML = "";
    const icon = this.doc.createElement("span");
    icon.className = "glyphicon glyphicon-warning-sign";
    bar.appendChild(icon);
    const text = this.doc.createElement("span");
    text.className = "surface-bar-text";
    text.textContent = model.text;
    bar.appendChild(text);
    const button = (cls, label, onClick, primary) => {
      const b = this.doc.createElement("button");
      b.type = "button";
      b.className = `btn ${primary ? "btn-warning" : "btn-default"} btn-sm ${cls}`;
      b.textContent = label;
      b.addEventListener("click", onClick);
      bar.appendChild(b);
    };
    const gone = missing.filter((s) => s.state === "blocked" || s.state === "failed").length;
    model.buttons.forEach((name) => {
      if (name === "open") button("surface-bar-open", gone > 1 ? "Open screens" : "Open screen", () => this.openScreens(), true);
      if (name === "howto") button("surface-bar-howto", "How to allow", () => { this._barHelp = !this._barHelp; this._renderBar(); });
      if (name === "grant") button("surface-bar-grant", "Allow window management", () => this.grantWindowManagement(), true);
      if (name === "setup") button("surface-bar-setup", "Reading station setup", () => this.openSetup());
    });
    const close = this.doc.createElement("button");
    close.type = "button";
    close.className = "close surface-bar-close";
    close.setAttribute("aria-label", "Dismiss");
    close.textContent = "\u00d7";
    close.addEventListener("click", () => {
      this._barDismissed = model.text;
      this._renderBar();
    });
    bar.appendChild(close);
    if (this._barHelp && model.buttons.includes("howto")) {
      const help = this.doc.createElement("div");
      help.className = "surface-bar-help";
      help.textContent = this.station.popupHelp ? this.station.popupHelp(this.win.location.origin) : "";
      bar.appendChild(help);
    }
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { SurfaceManager };

// What other files use.
Object.assign(DV, { SurfaceManager });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
