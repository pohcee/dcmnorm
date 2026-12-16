/**
 * SurfaceManager - one viewer across several windows, owned by the viewer's page (docs/viewer-host-contract.md section
 * 7, docs/viewer.md "More than one screen"). The host names the screens and opens a window for each (DVHostStation); in
 * every one is the surface page (src/surface/index.js). This draws panes into them through the same ViewportGrid,
 * StudyStore and source as the page's own: one study across all windows, nothing to synchronise. One per session, with
 * or without a station; without one it has no surfaces and does nothing.
 *
 *  - prepare(), before anything of the study is drawn: reads the screens, opens a window for each, and waits until
 *    every window that still shows something is seen to be blank. One that can't show that within BLANK_MS is closed.
 *  - setStudy(entry), then start(): each window, once its page is there, gets a copy of the toolbar row
 *    (ToolbarMirror), the patient, and the panes the hanging plan has for it (`hanging.screen(n)`: a layout and one
 *    assignment per pane; what waits for a prior is reserved until it is known). Every later change of a pane goes
 *    through the grid, as in the page's own window.
 *  - sections(): the screens whose windows can be used, for the hanging protocol to be fitted to. n of
 *    hanging.screen(n) is a window's place among them (sectionOf). One that could not be opened is left out, and the
 *    study is hung over the others. A window that the reader closes leaves the others as they are (but for
 *    HangingController.keepCurrent: the open study stays in the page's own): the next hanging is without it, and opened
 *    again before that it gets its plan back.
 *  - Patient safety. A surface is given the study it shows and an object of this page that names the study that is open
 *    (the lease); it blanks itself when the two differ, or the page goes (src/surface/index.js). Here: studyGuard,
 *    which the grid and every pane ask before a study goes on any window, and _audit, which asks again for what is on
 *    screen, four times a second. Both compare with the open study's own metadata (isSamePatient), and what can't be
 *    proven to be the same patient is not shown.
 *  - close() leaves the windows open and blank, for the host's next viewer to take over; closeAll() closes them.
 *  - The bar at the top of the viewer names the screens that don't show, with "Open screens" (blocked windows open in a
 *    click, at least one per click).
 *
 * Pure helpers are static (patientLine, barModel) for node tests (test/surfaces.test.js).
 */
(function (DV) {
// hanging-protocol.js's in the page; under node its module.
const smIsSamePatient =
  typeof DV.isSamePatient === "function" ? DV.isSamePatient : require("./hanging-protocol.js").isSamePatient;

// Keeps a promise from being waited for longer than `ms`; -> its value, or `late`.
function within(promise, ms, late) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(late), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const reason = (error) => (error && error.message ? error.message : error);

class SurfaceManager {
  static SURFACE_PREFIX = "surface-";
  static PAGE_MS = 10000; // for a window's page to load
  static BLANK_MS = 1000; // for a window to show that it is blank
  static OPEN_MS = 2000; // for the host to open the windows, before the study is drawn without them
  static POLL_MS = 250;

  // ---- pure ----

  // Same patient by PatientID and PatientBirthDate, both present and equal. Anything less is "not provably the same
  // patient" and is refused.
  static isSamePatient(a, b) {
    return smIsSamePatient(a, b);
  }

  // Who the study is of, in one line, with the date of birth as the viewer writes dates. Never empty.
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

  // What the bar at the top of the viewer says. screens: [{ name, state }], state "blocked" | "failed" | "closed" for
  // one that doesn't show. -> { text, help } (help: how to allow blocked windows) or null.
  static barModel(screens) {
    const parts = [];
    const say = (state, one, many) => {
      const names = screens.filter((s) => s.state === state).map((s) => s.name);
      if (!names.length) return;
      const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
      parts.push(`${list} ${names.length > 1 ? many : one}`);
    };
    const blocked = "could not open: the browser blocked the window";
    say("blocked", `${blocked}.`, `${blocked}s.`);
    say("failed", "did not load.", "did not load.");
    say("closed", "was closed.", "were closed.");
    return parts.length ? { text: parts.join(" "), help: screens.some((s) => s.state === "blocked") } : null;
  }

  // ---- owner ----

  // station: a DVHostStation.HostStation, or null. onSections(sections()): the usable screens changed after the study
  // was hung. onChanged(): a window opened, closed, blanked or was filled. onWindowClosed(): one that showed the study
  // is gone; what the others show is as it was.
  constructor({ grid, studyStore, source, station, onSections, onChanged, onWindowClosed }) {
    this.grid = grid;
    this.studyStore = studyStore;
    this.source = source;
    this.station = station || null;
    this.onSections = onSections || (() => {});
    this.onChanged = onChanged || (() => {});
    this.onWindowClosed = onWindowClosed || (() => {});
    this.primary = DVHostStation.MAIN;
    // { screen, id (the grid's), section, state, window, handle, doc, lease, mirror, filled, hungLayout }
    // state: "opening" | "ready" | "blocked" | "failed" | "closed"
    this.surfaces = [];
    this.entry = null;
    this.hanging = null;
    this._next = 1;
    this._opening = 0; // counts the rounds of opening, so that an answer of an earlier one is not used
    this._stopped = false;
    this._off = [];
    this._poll = null;
    this._bar = null;
    this._barHelp = false;
    this._barDismissed = null;
  }

  // Resolves once the study may be drawn, here and in the windows. Never rejects.
  async prepare() {
    if (!this.station || this._stopped) return;
    const onPageHide = () => this._letGo();
    const onPageShow = (event) => {
      if (event.persisted && !this._stopped) this._openAll().then(() => this._relay());
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    this._off.push(
      () => window.removeEventListener("pagehide", onPageHide),
      () => window.removeEventListener("pageshow", onPageShow),
      DVDateFormat.onChange(() => this._showAll()),
    );
    this._poll = setInterval(() => this._check(), SurfaceManager.POLL_MS);
    try {
      this._off.push(this.station.onChanged(() => this._screensChanged()));
    } catch (error) {
      console.warn("[screens] changes of the screens are not heard of:", reason(error));
    }
    const screens = await this.station.screens();
    if (this._stopped) return;
    if (screens.late) screens.late.then((late) => late && this._screensChanged(late));
    this._setScreens(screens);
    await within(this._openAll(), SurfaceManager.OPEN_MS + SurfaceManager.BLANK_MS);
    if (!this._stopped && this.surfaces.length) this.station.focus();
  }

  _setScreens({ primary, viewers }) {
    this.primary = primary;
    this.surfaces = viewers.map((screen) => ({
      screen,
      id: `${SurfaceManager.SURFACE_PREFIX}${this._next++}`,
      section: 0,
      state: "opening",
      window: null,
      handle: null,
      doc: null,
      lease: null,
      mirror: null,
      filled: false,
      hungLayout: null,
    }));
  }

  // Opens a window for every screen without one. Resolves when all have been tried and none shows an earlier study.
  _openAll() {
    const round = ++this._opening;
    return Promise.all(
      this.surfaces.filter((s) => s.state !== "ready").map((surface) => this._open(surface, round)),
    );
  }

  async _open(surface, round = this._opening) {
    surface.state = "opening";
    const { window: w, state } = await this.station.open(surface.screen.id);
    if (surface.dropped) this._closeWindow(w);
    // After close() it stays, as the others do: it is nobody's, and blank.
    if (this._stopped || surface.dropped || (round !== this._opening && surface.state !== "opening")) return;
    if (!w) {
      surface.state = state;
      this._sectionsLate();
      return;
    }
    surface.window = w;
    // What is in the window now goes first. Its page may be another one a moment later (the host loads it again):
    // _adopt waits for a page in any case, and _check takes a new one over.
    const blank = this._takeOver(surface);
    if (blank && !(await within(blank.then(() => true), SurfaceManager.BLANK_MS, false))) {
      console.warn("[screens] a window did not show that it is blank, and was closed: screen", surface.screen.id);
      this._release(surface);
      this._closeWindow(w);
      surface.state = "closed";
      this._sectionsLate();
      return;
    }
    if (blank) this._ready(surface);
    else this._adopt(surface);
  }

  // The surface page in the window, if it is there: -> a promise that it is seen to be blank, or null.
  _takeOver(surface) {
    try {
      const w = surface.window;
      const page = w.DVSurface;
      if (!page || page.version !== 1 || w.document.readyState === "loading") return null;
      surface.lease = { studyUid: null };
      surface.handle = page.adopt(window, surface.lease);
      surface.doc = w.document;
      return surface.handle.blank("Loading...");
    } catch (error) {
      surface.handle = surface.doc = surface.lease = null; // on its way to another page, or of another origin
      return null;
    }
  }

  // Waits for the window's page, PAGE_MS at most.
  async _adopt(surface) {
    const w = surface.window;
    const until = Date.now() + SurfaceManager.PAGE_MS;
    for (;;) {
      if (this._stopped || surface.window !== w || surface.state !== "opening") return;
      if (this._gone(w)) {
        surface.state = "closed";
        break;
      }
      if (this._takeOver(surface)) {
        this._ready(surface);
        return;
      }
      if (Date.now() > until) {
        surface.state = "failed";
        console.warn("[screens] the window of screen", surface.screen.id, "has not loaded the surface page");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this._sectionsLate();
  }

  _ready(surface) {
    if (this._stopped || surface.state !== "opening") return;
    surface.state = "ready";
    this.grid.attachDocument(surface.doc);
    this.source.watchActivity(surface.window);
    this._changed();
    if (this.hanging) this._fill(surface);
  }

  _gone(w) {
    try {
      return !w || w.closed;
    } catch {
      return true;
    }
  }

  _closeWindow(w) {
    try {
      if (w && !w.closed) w.close();
    } catch {
      // gone already
    }
  }

  // ---- the study ----

  // The study that is open, before anything of it is drawn.
  setStudy(entry) {
    this.entry = entry;
    if (this.surfaces.length) this._guard();
  }

  // With other windows, every one of them, this page's included, is checked; without, the page opens what it is given.
  _guard() {
    this.grid.studyGuard = (candidate) => this._mayShow(candidate);
  }

  _mayShow(candidate) {
    if (!candidate || !this.entry) return false;
    if (candidate.studyInstanceUID === this.entry.studyInstanceUID) return true;
    return SurfaceManager.isSamePatient(this.entry.metadata, candidate.metadata);
  }

  // The study is hung in this page's window: the others get theirs. hanging: { screen(n) -> { layout, assignments } |
  // null, apply(controller, assignment) -> Promise }.
  start(hanging) {
    this.hanging = hanging;
    this._renderBar();
    return Promise.all(this.surfaces.filter((s) => s.state === "ready" && !s.filled).map((s) => this._fill(s)));
  }

  // The screens to hang the study over: { primary, secondaries } of { mmPerPx }. From now on these are the sections.
  sections() {
    const usable = this.surfaces.filter((s) => s.state === "ready" || s.state === "opening");
    this.surfaces.forEach((s) => {
      s.section = usable.indexOf(s) + 1;
    });
    return this.station ? { primary: this.primary, secondaries: usable.map((s) => s.screen) } : null;
  }

  // The section of the grid's surface `id`, from 1; 0 for one that is not part of the hanging.
  sectionOf(id) {
    const surface = this.surfaces.find((s) => s.id === id);
    return surface ? surface.section : 0;
  }

  // A screen that the study was to be hung on has no window after all.
  _sectionsLate() {
    if (this._stopped) return;
    this._changed();
    if (this.hanging) this.onSections(this.sections());
  }

  // The hanging plan for this screen, or null. A layout the grid does not know is 1x1.
  _planFor(surface) {
    const planned = surface.section && this.hanging ? this.hanging.screen(surface.section) : null;
    if (!planned || !Array.isArray(planned.assignments)) return null;
    const known = DV.ViewportGrid.PANE_COUNT_BY_LAYOUT[planned.layout];
    return { layout: known ? planned.layout : "1x1", assignments: planned.assignments };
  }

  async _fill(surface) {
    if (surface.state !== "ready" || surface.filled || this._gone(surface.window) || !this.entry) return;
    const planned = this._planFor(surface) || { layout: "1x1", assignments: [] };
    surface.filled = true;
    try {
      // The toolbar's copy, the patient, the panes: in this order, so that no image is there before its patient.
      this._mirror(surface);
      this._show(surface);
      this.grid.setSurfaceCalibration(surface.id, surface.screen.mmPerPx);
      this.grid.addSurface(surface.id, surface.handle.container, planned.layout);
    } catch (error) {
      console.warn("[screens] screen", surface.screen.id, "could not be filled:", reason(error));
      this._release(surface);
      surface.state = "failed";
      this._sectionsLate();
      return;
    }
    surface.hungLayout = planned.layout;
    this._changed();
    await this._applyPanes(surface, planned.assignments);
  }

  _show(surface) {
    const studyUid = this.entry.studyInstanceUID;
    surface.lease.studyUid = studyUid;
    surface.handle.show({
      studyUid,
      patient: SurfaceManager.patientLine(this.entry.metadata, (date) => DVDateFormat.format(date)),
    });
  }

  _showAll() {
    for (const surface of this.surfaces) {
      if (surface.filled && surface.handle && surface.handle.live) this._show(surface);
    }
  }

  // Never rejects. reservedOnly: only the panes that still wait for a prior. What the reader put in a pane stays.
  _applyPanes(surface, assignments, { reservedOnly = false } = {}) {
    if (this._gone(surface.window)) return Promise.resolve();
    return Promise.all(
      this.grid.surfaceControllers(surface.id).map((controller, i) => {
        if (controller.userAssigned || (reservedOnly && !controller.isReserved)) return null;
        return this.hanging.apply(controller, assignments[i] || { empty: true }).catch((error) => {
          console.warn("[screens] a series was not shown on screen", surface.screen.id, reason(error));
        });
      }),
    );
  }

  // The hanging plan changed: the prior is known (reservedOnly), the reader picked a protocol, or there are other
  // screens. A screen whose layout is another one now is laid out again. A window not filled yet takes the plan then.
  hangingChanged({ reservedOnly = false } = {}) {
    if (this._stopped || !this.hanging) return Promise.resolve();
    return Promise.all(
      this.surfaces.map((surface) => {
        if (surface.state !== "ready" || !surface.filled || this._gone(surface.window)) return null;
        const planned = this._planFor(surface);
        if (!planned) return null;
        const other = planned.layout !== surface.hungLayout;
        if (other) {
          this.grid.setSurfaceLayout(surface.id, planned.layout, { autoFill: false });
          surface.hungLayout = planned.layout;
        }
        return this._applyPanes(surface, planned.assignments, { reservedOnly: reservedOnly && !other });
      }),
    );
  }

  // ---- while it is open ----

  // Four times a second.
  _check() {
    if (this._stopped) return;
    for (const surface of this.surfaces) {
      if (surface.state !== "ready") continue;
      if (this._gone(surface.window) || !surface.handle.live) {
        // Closed, or another viewer's now.
        this._release(surface);
        surface.state = "closed";
        this._changed();
        this.onWindowClosed();
      } else if (!this._sameDocument(surface)) {
        this._release(surface);
        surface.state = "opening";
        this._changed();
        this._adopt(surface);
      }
    }
    this._audit();
  }

  _sameDocument(surface) {
    try {
      return surface.window.document === surface.doc;
    } catch {
      return false;
    }
  }

  // What is on screen, in every window, is asked about again: a study's metadata can change while it is open.
  _audit() {
    if (!this.grid.studyGuard || !this.entry) return;
    for (const controller of this.grid.controllers) {
      if (controller.studyEntry && !this._mayShow(controller.studyEntry)) {
        console.warn("[screens] a pane was emptied: its study is not provably of the same patient");
        controller.showReserved("");
        controller.clearReserved();
      }
      const fusion = controller._fusion;
      if (fusion && fusion.overlay && !this._mayShow(fusion.overlay.studyEntry)) fusion.removeOverlay();
    }
  }

  // The host's screens are others now (`screens`: they are known already). The same ones again: only their sizes.
  async _screensChanged(screens = null) {
    const now = screens || (await this.station.screens());
    if (this._stopped || now.late) return;
    const same = (a, b) => a.length === b.length && a.every((s, i) => s.id === b[i].id);
    const before = this.surfaces;
    if (same(now.viewers, before.map((s) => s.screen))) {
      this.primary = now.primary;
      before.forEach((surface, i) => {
        surface.screen = now.viewers[i];
        if (surface.filled) this.grid.setSurfaceCalibration(surface.id, surface.screen.mmPerPx);
      });
      if (this.hanging) this.grid.setSurfaceCalibration(DV.ViewportGrid.MAIN_SURFACE, this.primary.mmPerPx);
      return;
    }
    this._setScreens(now);
    // A window of a screen that stays keeps what it shows; one whose screen is gone goes.
    this.surfaces = this.surfaces.map((fresh) => {
      const kept = before.find((s) => s.screen.id === fresh.screen.id);
      return kept ? Object.assign(kept, { screen: fresh.screen }) : fresh;
    });
    for (const surface of before) {
      if (this.surfaces.includes(surface)) continue;
      this._drop(surface);
    }
    if (this.entry && this.surfaces.length) this._guard();
    this._changed();
    await within(this._openAll(), SurfaceManager.OPEN_MS + SurfaceManager.BLANK_MS);
    if (this._stopped) return;
    this.station.focus();
    this._relay();
  }

  // The study over the screens there are now, once it is hung at all.
  _relay() {
    if (this._stopped || !this.hanging) return;
    this.onSections(this.sections());
    this.start(this.hanging);
  }

  // ---- a surface's toolbar ----

  // This page's toolbar row with the patient's details, live on the surface (src/viewer/toolbar-mirror.js).
  _mirror(surface) {
    const { toolbar, tools } = surface.handle;
    surface.mirror = new DV.ToolbarMirror({
      ownerDoc: document,
      surfaceWin: surface.window,
      slots: { toolbar, tools },
      onLayout: (layout) => this.setScreenLayout(surface, layout),
      onBeforeAction: () => this._activateOn(surface),
    });
  }

  // A toolbar on another screen acts on what that screen shows: when the active pane is in another window, the
  // surface's first pane becomes the active one before the control acts. The page's own toolbar keeps acting on the
  // active pane wherever it is.
  _activateOn(surface) {
    const active = this.grid.activeController;
    if (active && active.surfaceId === surface.id) return;
    const first = this.grid.surfaceControllers(surface.id)[0];
    if (first) this.grid.setActiveIndex(this.grid.controllers.indexOf(first));
  }

  // The Layout menu of a surface's toolbar: that screen's panes only. Panes it adds follow what its first pane shows,
  // by the main grid's rule (ViewportGrid.nextSeriesForNewPane).
  setScreenLayout(surface, layout) {
    if (surface.state !== "ready" || !DV.ViewportGrid.PANE_COUNT_BY_LAYOUT[layout]) return;
    const before = this.grid.surfaceControllers(surface.id);
    this.grid.setSurfaceLayout(surface.id, layout);
    const panes = this.grid.surfaceControllers(surface.id);
    const first = panes[0];
    if (!first || !first.studyEntry || first.seriesIndex < 0) return;
    // Every window's panes count as shown: a series is not repeated on another screen.
    const occupied = this.grid.seriesOnPanes(this.grid.controllers, first.studyEntry);
    const { seriesList, studyInstanceUID } = first.studyEntry;
    panes.forEach((controller) => {
      if (before.includes(controller) || controller.studyEntry) return;
      const seriesIndex = DV.ViewportGrid.nextSeriesForNewPane(seriesList, first.seriesIndex, occupied);
      if (seriesIndex < 0) return;
      occupied.add(seriesIndex);
      const index = this.grid.controllers.indexOf(controller);
      const how = { source: "protocol" };
      const loading = this.grid.activateSeriesInPane(index, studyInstanceUID, seriesIndex, undefined, how);
      loading.catch((error) => {
        console.warn("[screens] a series was not shown on screen", surface.screen.id, reason(error));
      });
    });
  }

  // ---- the end ----

  // Blanks the surface and takes this page's parts out of it. Its window stays, and so does surface.window.
  _release(surface) {
    const quietly = (fn) => {
      try {
        fn();
      } catch (error) {
        console.warn("[screens] a part of screen", surface.screen.id, "did not close cleanly:", reason(error));
      }
    };
    if (surface.lease) surface.lease.studyUid = null;
    if (surface.handle) quietly(() => surface.handle.blank("Waiting for the viewer..."));
    if (surface.mirror) quietly(() => surface.mirror.destroy());
    quietly(() => this.grid.removeSurface(surface.id));
    quietly(() => this.grid.setSurfaceCalibration(surface.id, null));
    if (surface.doc) {
      quietly(() => this.grid.detachDocument(surface.doc));
      quietly(() => DV.GpuSharedContext.release(surface.doc));
    }
    if (surface.window) quietly(() => this.source.unwatchActivity(surface.window));
    surface.mirror = surface.handle = surface.doc = surface.lease = null;
    surface.filled = false;
    surface.hungLayout = null;
  }

  // Closes its window, for good; one that is still to come too.
  _drop(surface) {
    this._release(surface);
    surface.state = "closed";
    surface.dropped = true;
    this._closeWindow(surface.window);
  }

  // The page goes, or may: every window is blank, and waits for this page (back from the browser's cache) or the next.
  _letGo() {
    for (const surface of this.surfaces) {
      this._release(surface);
      if (surface.state === "ready") surface.state = "opening";
    }
  }

  // The viewer closes; -> the windows it leaves open, blank.
  close() {
    if (this._stopped) return [];
    this._stopped = true;
    clearInterval(this._poll);
    this._off.forEach((off) => off());
    this._off = [];
    this._letGo();
    const windows = this.surfaces.map((s) => s.window).filter((w) => !this._gone(w));
    this.surfaces = [];
    this.grid.studyGuard = null;
    this.entry = this.hanging = null;
    if (this._bar) this._bar.remove();
    this._bar = null;
    return windows;
  }

  // Closes every window; the viewer goes on in its own.
  closeAll() {
    this.surfaces.forEach((surface) => this._drop(surface));
    this.surfaces = [];
    this._changed();
    this.onWindowClosed();
  }

  // ---- what the host and the reader see ----

  list() {
    const stateOf = (s) => {
      if (!s.window || !["ready", "opening"].includes(s.state) || this._gone(s.window)) return "closed";
      return s.handle && s.handle.showing ? "open" : "blank";
    };
    return this.surfaces.map((s) => ({ screenId: s.screen.id, state: stateOf(s) }));
  }

  _changed() {
    this._renderBar();
    this.onChanged();
  }

  // "Open screens" (a click): every screen without a window. Where windows are blocked a click may open only one, and
  // the bar stays for the rest.
  openScreens() {
    const missing = this.surfaces.filter((s) => ["blocked", "failed", "closed"].includes(s.state));
    const outside = missing.some((s) => !s.section);
    const opened = Promise.all(missing.map((s) => this._open(s)));
    // A screen that the study was not hung on is part of it now.
    if (outside) opened.then(() => this._relay());
    this._renderBar();
  }

  _renderBar() {
    if (this._stopped) return;
    const name = (s) => (/^\d+$/.test(s.screen.id) ? `Screen ${s.screen.id}` : `Screen "${s.screen.id}"`);
    const model = SurfaceManager.barModel(this.surfaces.map((s) => ({ name: name(s), state: s.state })));
    if (this._bar) this._bar.remove();
    this._bar = null;
    if (!model) this._barDismissed = null;
    if (!model || this._barDismissed === model.text) return;
    const make = (tag, className, text, parent) => {
      const el = document.createElement(tag);
      el.className = className;
      if (text) el.textContent = text;
      if (tag === "button") el.type = "button";
      if (parent) parent.appendChild(el);
      return el;
    };
    const bar = (this._bar = make("div", "surface-bar", "", null));
    bar.setAttribute("role", "alert");
    make("span", "glyphicon glyphicon-warning-sign", "", bar);
    make("span", "surface-bar-text", model.text, bar);
    const gone = this.surfaces.filter((s) => s.state !== "ready" && s.state !== "opening").length;
    const label = gone > 1 ? "Open screens" : "Open screen";
    const open = make("button", "btn btn-warning btn-sm surface-bar-open", label, bar);
    open.addEventListener("click", () => this.openScreens());
    if (model.help) {
      const help = make("button", "btn btn-default btn-sm surface-bar-howto", "How to allow", bar);
      help.addEventListener("click", () => {
        this._barHelp = !this._barHelp;
        this._renderBar();
      });
    }
    const close = make("button", "close surface-bar-close", "×", bar);
    close.setAttribute("aria-label", "Dismiss");
    close.addEventListener("click", () => {
      this._barDismissed = model.text;
      this._renderBar();
    });
    if (this._barHelp && model.help) {
      const help = `Allow pop-up windows for ${window.location.host} in the browser's settings for this site`;
      make("div", "surface-bar-help", `${help}, then open the screens.`, bar);
    }
    const layer = DV.layerOf(document);
    (layer.querySelector(".viewer-shell") || layer).prepend(bar); // a row of its own: it covers nothing
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { SurfaceManager };

// What other files use.
Object.assign(DV, { SurfaceManager });
})((globalThis.DV = globalThis.DV || {}));
