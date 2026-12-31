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
 *    screen, four times a second. Both compare with the open study's own metadata (patientProblem), and what can't be
 *    proven to be the same patient is not shown: the pane says why, and the list of studies too.
 *  - A window has one owner. Another viewer that takes it (a second tab of the host's) gets new elements there, and
 *    calls lease.lost() of this one, which then has nothing in it any more (_lost).
 *  - A window whose page doesn't come is "failed" after PAGE_MS. The page tries its stylesheet twice itself; its script
 *    is asked for again by loading the page again: once by itself when it was refused, and when the window is opened
 *    again. Only the surface page that isn't running is loaded again, which nobody can have anything in, and never over
 *    a navigation of the host's (_adopt). One that comes later, or that the reader reloads, is taken (_check), if this
 *    page was the last to open the window: otherwise it may be meant for another viewer.
 *  - Whatever was waited for may come too late: _wants asks, for each opening of a window, whether it still counts.
 *  - close() leaves the windows open and blank, for the host's next viewer to take over; closeAll() closes them.
 *  - The next study of the same session (session.openStudy) gets them as `left`, and the host isn't asked for them: they
 *    are not opened, loaded or brought to the front again. A screen whose window the reader closed, or another viewer
 *    took, stays as it was, with the bar that says so.
 *  - The bar at the top of the viewer names the screens that don't show, with "Open screens" (blocked windows open in a
 *    click, at least one per click).
 *
 * Pure helpers are static (patientLine, barModel) for node tests (test/surfaces.test.js).
 */
(function (DV) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
// hanging-protocol.js's in the page; under node its module.
const smRules = typeof DV.studyRefusal === "function" ? DV : require("./hanging-protocol.js");

// Keeps a promise from being waited for longer than `ms`; -> its value, or `late`.
function within(promise, ms, late) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(late), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const reason = (error) => (error && error.message ? error.message : error);

// The surface page's script: the module itself, or the package's entry point for it.
const SURFACE_SCRIPTS = ((script) => {
  if (!script || !script.src) return [];
  return ["../surface/index.js", "../../surface.js"].map((path) => new URL(path, script.src).href);
})(typeof document === "undefined" ? null : document.currentScript);

// Whether this is the surface page (index.html beside src/surface/index.js, or a page of the host's own with that
// script), which isn't there for an owner: its script or its styles have not come.
function isSurfaceNotRunning(w) {
  const scripts = [...w.document.querySelectorAll('script[type="module"][src]')];
  return !w.DVSurface && scripts.some((script) => SURFACE_SCRIPTS.includes(script.src.split(/[?#]/)[0]));
}

function documentOf(w) {
  try {
    return w.document;
  } catch {
    return null; // of another origin
  }
}

// Whether the surface page is there, for one viewer or the other.
function surfaceOf(w) {
  try {
    return w.DVSurface || null;
  } catch {
    return null; // of another origin
  }
}

// Whether this page was the last to open the window: opening it by its name says so anew, and a reload keeps it.
function isOpener(w) {
  try {
    return w.opener === window;
  } catch {
    return false;
  }
}

// Whether the page that is in the window now is being left, for another one or for itself: `left` from then on.
function watchLeaving(w) {
  const watch = { left: false, off() {} };
  const onLeave = () => {
    watch.left = true;
  };
  try {
    w.addEventListener("beforeunload", onLeave);
    watch.off = () => {
      try {
        w.removeEventListener("beforeunload", onLeave);
      } catch {
        // another page
      }
    };
  } catch {
    // of another origin
  }
  return watch;
}

// window -> the document in it that the surface page didn't come in. Emptied with the session: it holds on to both.
const stuck = new Map();

// window -> { doc, leaving, since, isDone }: the surface page in it is of another version of the viewer, as after a reload for
// a newer one: other styles and another script than this viewer's panes are made for. It is loaded again, once.
const outdated = new WeakMap();

// Whether the page in `w` is still to be waited for because of that. A host may send the window to another address as it
// gives it, and that navigation wins: hence the pause. A page that is still another one after it was loaded again, or
// that doesn't go, is taken as it is.
function isOutdated(w, page) {
  const known = outdated.get(w);
  if (!DV.viewerVersion || page.viewer === DV.viewerVersion) {
    if (known) known.leaving.off();
    outdated.delete(w);
    return false;
  }
  if (!known) {
    outdated.set(w, { doc: w.document, leaving: watchLeaving(w), since: Date.now(), isDone: false });
    return true;
  }
  if (known.doc !== w.document) {
    known.leaving.off();
    // The host's own navigation led to an old page too: that one is loaded again.
    if (!known.isDone) outdated.delete(w);
    return !known.isDone;
  }
  const passed = Date.now() - known.since;
  if (!known.isDone && !known.leaving.left && passed >= SurfaceManager.SCRIPT_MS) {
    known.isDone = true;
    known.since = Date.now();
    // Another viewer that has it lets go first, and doesn't take it back.
    if (page.owned) page.adopt(window, { studyUid: null, lost() {} }).release();
    w.location.reload();
    return true;
  }
  return passed < SurfaceManager.OLD_MS;
}

// They are watched while the host is asked for a window: it may send one of them to an address as it gives it.
// -> window -> { doc, leaving }
function watchStuck() {
  const watched = new Map();
  for (const [w, doc] of stuck) {
    if (w.closed || documentOf(w) !== doc) stuck.delete(w);
    else watched.set(w, { doc, leaving: watchLeaving(w) });
  }
  return watched;
}

// window -> the token of the session of this page that has it, or is opening it.
const holders = new WeakMap();

// Closes `w` unless another session has it, of this page or of another one.
function closeIfFree(w, token) {
  try {
    if (!w || w.closed) return;
    const holder = holders.get(w);
    if (holder && holder !== token) return;
    if (w.DVSurface && w.DVSurface.owned) return;
    w.close();
  } catch {
    // gone already, or of another origin
  }
}

// The windows that a closed viewer leaves open, and what became of the others. It holds nothing else of it: a host may
// keep its closed sessions.
class LeftWindows {
  constructor(token) {
    this.token = token;
    this.windows = new Set();
    this.screens = new Map(); // screen id -> { window, state }, for the next study's SurfaceManager
    this.yielded = false;
    this.dismissed = null; // the text of the bar that the reader dismissed
    this.covers = []; // { window, cover: the promise that it is seen to be blank }
    this._blanked = null;
    this.closing = false;
  }

  add(w) {
    if (this.closing) closeIfFree(w, this.token);
    else if (w) this.windows.add(w);
  }

  // A screen's window goes to the viewer that asks for it, with what became of it: once.
  take(screenId) {
    const was = this.screens.get(screenId) || null;
    this.screens.delete(screenId);
    if (was) this.windows.delete(was.window);
    return was;
  }

  // Resolves once none of the windows can show the study any more. One that isn't seen to be blank in time is closed.
  // Every call waits for that: the next study, and the one that is opened in its place.
  blanked() {
    const blanked = ({ window: w, cover }) =>
      within(Promise.resolve(cover).then(() => true, () => false), SurfaceManager.BLANK_MS, false).then((isBlank) => {
        if (isBlank || !w || w.closed) return;
        console.warn("[screens] a window did not show that it is blank, and was closed");
        closeIfFree(w, this.token);
      });
    this._blanked = this._blanked || Promise.all(this.covers.map(blanked)).then(() => {});
    return this._blanked;
  }

  list() {
    const isThere = ({ window: w, state }) => ["ready", "opening"].includes(state) && !!w && !w.closed;
    return [...this.screens].map(([screenId, was]) => ({ screenId, state: isThere(was) ? "blank" : "closed" }));
  }

  // Those that no later session has; also what is still to come.
  close() {
    this.closing = true;
    this.windows.forEach((w) => closeIfFree(w, this.token));
    this.windows.clear();
    for (const was of this.screens.values()) Object.assign(was, { window: null, state: "closed" });
  }
}

class SurfaceManager {
  static SURFACE_PREFIX = "surface-";
  static PAGE_MS = 10000; // for a window's page to load; also for the host to give the window, for isFilling
  // From the load event of a window, by which its script has run or failed, until that is asked for again; and how long
  // a navigation of the host's may take to begin.
  static SCRIPT_MS = 500;
  // The same for a page that was there before the host was asked: the host may have sent the window elsewhere as it
  // gave it, and that page goes only when the other one answers.
  static OLD_MS = 5000;
  static BLANK_MS = 1000; // for a window to show that it is blank
  static OPEN_MS = 2000; // for the host to open the windows, before the study is drawn without them
  static POLL_MS = 250;
  static RAISE_MS = 600; // the focus events of bringing the set up come within this
  static MOVE_MS = 100; // a focus this near (before or after) a window of the set losing it is a move inside the set
  static DECIDE_MS = 50; // how long after a focus that is decided: a platform may tell the blur after the focus

  // ---- pure ----

  // Which of the details that say who it is the study has.
  static patientDetails(metadata) {
    const m = metadata || {};
    const has = (value) => String(Array.isArray(value) ? value[0] : value == null ? "" : value).trim() !== "";
    const keys = { name: m.PatientName, id: m.PatientID, dob: m.PatientBirthDate };
    return Object.keys(keys).filter((key) => has(keys[key]));
  }

  // For support: how many screens there are and what became of them. Nothing of the host's names, or of the study.
  static supportLine(states, hasStation) {
    if (!states.length) return `no other screens: the host ${hasStation ? "has none" : "gives no station"}`;
    const words = {
      ready: "in use",
      blocked: "blocked by the browser",
      failed: "not loaded",
      closed: "closed",
      taken: "used by another viewer",
    };
    const parts = Object.keys(words)
      .map((state) => [states.filter((s) => s === state).length, words[state]])
      .filter(([count]) => count)
      .map(([count, word]) => `${count} ${word}`);
    return `${states.length} other screen${states.length > 1 ? "s" : ""}: ${parts.join(", ")}`;
  }

  // Who the study is of, in one line, with the date of birth as the viewer writes dates. Never empty.
  static patientLine(metadata, formatDate) {
    const m = metadata || {};
    const parts = [];
    const text = (value) => String(Array.isArray(value) ? value[0] : value == null ? "" : value).trim();
    if (text(m.PatientName)) parts.push(text(m.PatientName));
    if (text(m.PatientID)) parts.push(t("ID: {id}", { id: text(m.PatientID) }));
    if (!parts.length) parts.push(t("This study has no patient name or ID"));
    if (text(m.PatientBirthDate)) parts.push(t("DOB: {date}", { date: formatDate(text(m.PatientBirthDate)) }));
    return parts.join("   ");
  }

  // What the bar at the top of the viewer says. screens: [{ name, state }], state "blocked" | "failed" | "closed" |
  // "taken" (another viewer has it) for one that doesn't show. -> { text, help } (help: how to allow blocked windows)
  // or null.
  static barModel(screens) {
    const parts = [];
    // one(screen), many(screens): the sentence of one screen, of several ("Screen 2 and Screen 3").
    const say = (state, one, many) => {
      const names = screens.filter((s) => s.state === state).map((s) => s.name);
      if (!names.length) return;
      if (names.length === 1) return void parts.push(one(names[0]));
      parts.push(many(t("{screens} and {screen}", { screens: names.slice(0, -1).join(", "), screen: names[names.length - 1] })));
    };
    say("blocked", (screen) => t("{screen} couldn't open: allow pop-ups for this site.", { screen }),
      (screens) => t("{screens} couldn't open: allow pop-ups for this site.", { screens }));
    say("failed", (screen) => t("{screen} did not load.", { screen }), (screens) => t("{screens} did not load.", { screens }));
    say("closed", (screen) => t("{screen} was closed.", { screen }), (screens) => t("{screens} were closed.", { screens }));
    say("taken", (screen) => t("{screen} is used by another viewer.", { screen }),
      (screens) => t("{screens} are used by another viewer.", { screens }));
    return parts.length ? { text: parts.join(" "), help: screens.some((s) => s.state === "blocked") } : null;
  }

  // What a reader calls the screen at `index` among the host's other screens: by its place, the page's own being the
  // first. Never the host's id or the name of its window, which mean nothing to a reader.
  static screenName(index) {
    return t("Screen {number}", { number: index + 2 });
  }

  // ---- owner ----

  // station: a DVHostStation.HostStation, or null. left: the LeftWindows of the study before in the same session, or
  // null. onSections(sections()): the usable screens changed after the study was hung. onChanged(): a window opened,
  // closed, blanked or was filled. onWindowClosed(): one that showed the study is gone; what the others show is as it
  // was. onChecked(): the studies were asked about again, whether they may show. linked: the windows are one set
  // (mount's windows.linked): the reader closing one closes all of them, the bar never says that one was closed, and
  // they come to the front together (focusAll). onSetClosed({ reason, screen? }): the set was closed, by the reader
  // ("reader": closed screen `screen`, "Screen 2" ...) or by closeAll() ("host").
  constructor({ grid, studyStore, source, station, left, onSections, onChanged, onWindowClosed, onChecked, linked, onSetClosed }) {
    this.grid = grid;
    this.studyStore = studyStore;
    this.source = source;
    this.station = station || null;
    this.onSections = onSections || (() => {});
    this.onChanged = onChanged || (() => {});
    this.onWindowClosed = onWindowClosed || (() => {});
    this.onChecked = onChecked || (() => {});
    this.linked = !!linked;
    this.onSetClosed = onSetClosed || (() => {});
    this._raising = 0; // until when (ms) a focus is this one's own bringing the set up, not the reader's
    this._blurred = -Infinity; // when (ms) a window of the set last lost the focus
    this._inFrame = false; // the page's focus went into an iframe of its own: it never left the set
    this._deciding = 0; // the timer of a focus being decided
    this.primary = DVHostStation.MAIN;
    // { screen, id (the grid's), section, state, given, asLeft (both: _surface), window, handle, doc, lease, mirror,
    //   filled, hungLayout, attempt, flight, isUnanswered, loading, late, lateDoc, isOpener }
    // state: "opening" | "ready" | "blocked" | "failed" | "closed" | "taken"
    // attempt: counts its openings; what comes back for an earlier one isn't wanted any more (_wants). flight: the
    //   promise of the one under way, until the window is there and blank. isUnanswered: the host has not given the
    //   window within PAGE_MS; it still may. loading: its page is waited for. late: "failed" because the page didn't
    //   come in time; it still may. lateDoc: the document that was then taken, which is done once. isOpener:
    //   whether this page was the last to open the window when the host gave it.
    this.surfaces = [];
    this.entry = null;
    this.hanging = null;
    this._next = 1;
    this._asked = 0; // counts the questions for the screens: only the latest one's answer is used
    this._answer = null; // the promise of that
    this._known = false; // there was an answer
    this._token = {}; // this session, in `holders`
    this._left = null; // LeftWindows, after close()
    this._before = left || null; // those of the study before
    this._hostOpened = false; // the host was asked for a window since it last brought them to the front
    // Another viewer took a window; until the reader takes them back, this one opens none.
    this._yielded = !!left && left.yielded;
    this._out = false; // the viewer's element isn't on the page
    this._said = "";
    this._stopped = false;
    this._off = [];
    this._poll = null;
    this._bar = null;
    this._barHelp = false;
    this._barDismissed = left ? left.dismissed : null;
  }

  // Resolves once the study may be drawn, here and in the windows. Never rejects.
  async prepare() {
    if (this._stopped) return;
    if (!this.station) {
      this._say();
      return;
    }
    const onPageHide = () => this._letGo();
    const onPageShow = (event) => {
      if (event.persisted && !this._stopped) this._openAll().then(() => this._relay());
    };
    const onFocus = () => this._focused(window);
    // Focus into an iframe of the page (a host's widget) blurs the page's window, but stays in it.
    const onBlur = () => {
      const active = document.activeElement;
      if (active && active.tagName === "IFRAME") this._inFrame = true;
      else this._blur();
    };
    // Windows of the viewer's own beside the set (the Documents window): moving to them and back is a move inside it.
    const onOwnBlur = () => this._blur();
    document.addEventListener("dv:own-window-blur", onOwnBlur);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    this._off.push(
      () => window.removeEventListener("pagehide", onPageHide),
      () => window.removeEventListener("pageshow", onPageShow),
      () => window.removeEventListener("focus", onFocus),
      () => window.removeEventListener("blur", onBlur),
      () => document.removeEventListener("dv:own-window-blur", onOwnBlur),
      () => clearTimeout(this._deciding),
      DVDateFormat.onChange(() => this._showAll()),
    );
    if (DV.viewerConfig) this._off.push(DV.viewerConfig.onChange(() => DV.eachOne(this.surfaces, "the host's config", (s) => this._paint(s))));
    this._poll = setInterval(() => this._check(), SurfaceManager.POLL_MS);
    try {
      this._off.push(this.station.onChanged(() => this._ask()));
    } catch (error) {
      console.warn("[screens] changes of the screens are not heard of:", reason(error));
    }
    this._ask();
    // The answer to the latest question, with its windows: the host may tell of a change meanwhile.
    for (let answer = null; answer !== this._answer && !this._stopped; ) {
      answer = this._answer;
      await answer;
    }
    this._say();
  }

  // ---- which screens there are ----

  // The host is asked, at the start and for every change it tells of. Never rejects.
  _ask() {
    if (!this._stopped) this._answer = this._read(++this._asked);
    return this._answer;
  }

  async _read(round) {
    const latest = () => !this._stopped && round === this._asked;
    const now = await this.station.screens();
    if (!latest()) return;
    if (now.late) now.late.then((late) => late && latest() && this._take(late));
    // A host that takes long: the study is hung without the screens, or on the ones there were.
    if (now.late && this._known) return;
    this._known = true;
    await this._take(now);
  }

  // These are the screens now. A window of a screen that stays keeps what it shows; one whose screen is gone goes.
  // Every viewer of the host hears of it: one that another viewer took windows from leaves those and the new ones to it.
  async _take({ primary, viewers, late = null }) {
    const before = this.surfaces;
    this.primary = primary;
    this.surfaces = viewers.map((screen) => {
      const kept = before.find((s) => s.screen.id === screen.id);
      return kept ? Object.assign(kept, { screen }) : this._surface(screen);
    });
    if (!late) this._closeGone();
    for (const s of this.surfaces) if (s.filled) this.grid.setSurfaceCalibration(s.id, s.screen.mmPerPx);
    if (this.hanging) this.grid.setSurfaceCalibration(DV.ViewportGrid.MAIN_SURFACE, primary.mmPerPx);
    if (before.length === this.surfaces.length && before.every((s, i) => s === this.surfaces[i])) {
      // The same ones again, maybe with other sizes: those that are being opened go on.
      await this._bounded(Promise.all(before.map((s) => s.flight)));
      return;
    }
    for (const surface of before) if (!this.surfaces.includes(surface)) this._drop(surface);
    if (this.entry && this.surfaces.length) this._guard();
    this._changed();
    await this._bounded(this._openAll());
    if (this._stopped) return;
    const isOther = this._hostOpened || before.length;
    this._hostOpened = false;
    if (!this._yielded && isOther) this.station.focus();
    this._relay();
  }

  _bounded(promise) {
    return within(promise, SurfaceManager.OPEN_MS + SurfaceManager.BLANK_MS);
  }

  // What the study before left of the screens that the host no longer names.
  _closeGone() {
    if (!this._before) return;
    for (const id of [...this._before.screens.keys()]) closeIfFree(this._before.take(id).window, this._before.token);
  }

  _surface(screen) {
    const was = this._before && this._before.take(screen.id);
    const isLeft = !!was && ["ready", "opening"].includes(was.state);
    const given = isLeft && !this._gone(was.window) ? was.window : null;
    const state = was ? (given ? "opening" : isLeft ? "closed" : was.state) : this._yielded ? "taken" : "opening";
    const failed = state === "failed" ? was.window : null; // its page may still come
    return {
      screen,
      id: `${SurfaceManager.SURFACE_PREFIX}${this._next++}`,
      section: 0,
      state,
      given, // the window that the study before had there, until it is taken
      // Nobody has asked for it: it stays without a window. Linked: the set the reader closed comes back with the next study.
      asLeft: !!was && !given && !this.linked,
      window: failed,
      handle: null,
      doc: null,
      lease: null,
      mirror: null,
      filled: false,
      hungLayout: null,
      attempt: 0,
      flight: null,
      isUnanswered: false,
      loading: false,
      late: !!failed,
      lateDoc: null,
      isOpener: !!failed && isOpener(failed),
    };
  }

  // ---- the windows ----

  // Opens a window for every screen without one. Resolves when all have been tried and none shows an earlier study.
  // Nobody asked for it: the windows that another viewer has stay its own (openScreens() takes them back).
  _openAll() {
    const isWanted = (s) => s.given || (!this._yielded && s.state !== "ready" && !s.asLeft);
    const wanted = this.surfaces.filter(isWanted);
    for (const s of this.surfaces) s.asLeft = false; // a change of the screens opens it, as any that was closed
    // What was let go of (_letGo) and isn't opened again is the other viewer's to take, as any screen without a window is.
    const left = this.surfaces.filter((s) => s.state === "opening" && !s.flight && !s.loading && !wanted.includes(s));
    for (const s of left) s.state = "taken";
    if (left.length) this._changed();
    return Promise.all(wanted.map((surface) => this._open(surface)));
  }

  _open(surface) {
    if (surface.flight) return surface.flight;
    if (surface.loading) return Promise.resolve();
    const attempt = ++surface.attempt;
    const flight = this._openOnce(surface, () => this._wants(surface, attempt)).finally(() => {
      if (surface.flight === flight) surface.flight = null;
    });
    surface.flight = flight;
    return flight;
  }

  // Whether this opening of it is still wanted: asked after everything that was waited for.
  _wants(surface, attempt) {
    return !this._stopped && surface.attempt === attempt && this.surfaces.includes(surface);
  }

  async _openOnce(surface, wanted) {
    surface.state = "opening";
    surface.late = false;
    const asked = performance.timeOrigin + performance.now();
    const watched = watchStuck();
    const { given } = surface;
    surface.given = null;
    if (!given) this._hostOpened = true;
    const { window: w, state } = given ? { window: given, state: "open" } : await this._windowFor(surface, wanted);
    const known = watched.get(w) || null;
    watched.forEach((one) => one !== known && one.leaving.off());
    if (!wanted()) {
      if (known) known.leaving.off();
      this._unwanted(surface, w);
      return;
    }
    if (!w) {
      surface.state = state;
      this._sectionsLate();
      return;
    }
    surface.window = w;
    surface.isOpener = isOpener(w);
    holders.set(w, this._token);
    // What is in the window now goes first. Its page may be another one a moment later (the host loads it again):
    // _adopt waits for a page in any case, and _check takes a new one over.
    const blank = this._takeOver(surface);
    if (!blank) {
      surface.loading = true;
      this._adopt(surface, wanted, { asked, known });
      return;
    }
    if (known) known.leaving.off();
    const isBlank = await within(blank.then(() => true), SurfaceManager.BLANK_MS, false);
    if (!wanted()) return;
    if (isBlank) {
      this._ready(surface);
      return;
    }
    console.warn("[screens] a window did not show that it is blank, and was closed: screen", surface.screen.id);
    this._release(surface);
    this._closeWindow(surface);
    surface.state = "closed";
    this._sectionsLate();
  }

  // The host's answer. One that never comes is waited for, but nothing else is held back by it after PAGE_MS.
  async _windowFor(surface, wanted) {
    const answer = this.station.open(surface.screen.id);
    surface.isUnanswered = false;
    within(answer.then(() => true), SurfaceManager.PAGE_MS, false).then((isAnswered) => {
      if (isAnswered || !wanted()) return;
      surface.isUnanswered = true;
      this._changed();
    });
    const got = await answer;
    if (wanted()) surface.isUnanswered = false;
    return got;
  }

  // Whether a window is still being opened, and gets its panes once it is there. Each comes to an end: it is filled, or it
  // is given up, at the latest PAGE_MS after the host gave it, or when the host hasn't given it by then.
  get isFilling() {
    return this.surfaces.some((s) => s.state === "opening" && !s.isUnanswered);
  }

  // Whether a window that is there is yet to have its panes, or to give them their series.
  get isHanging() {
    return this.surfaces.some((s) => this._live(s) && (s.isHanging || (!!this.hanging && !!this.entry && !s.filled)));
  }

  // A window that comes when nobody here waits for it. After close() it stays, as the others do: it is nobody's, and
  // blank. Of a screen that is gone it goes, unless the screen is there again and has the same window.
  _unwanted(surface, w) {
    if (!w) return;
    if (this._stopped) this._left.add(w);
    else if (!this.surfaces.some((s) => s.screen.id === surface.screen.id)) closeIfFree(w, this._token);
  }

  // The surface page in the window, if it is there: -> a promise that it is seen to be blank, or null.
  _takeOver(surface) {
    try {
      const w = surface.window;
      const page = w.DVSurface;
      if (!page || page.version !== 1 || w.document.readyState === "loading" || isOutdated(w, page)) return null;
      const lease = { studyUid: null, lost: () => this._lost(surface, lease) };
      surface.lease = lease;
      surface.handle = page.adopt(window, lease);
      surface.doc = w.document;
      DV.setLayer(surface.doc, surface.handle.root);
      this._paint(surface);
      return surface.handle.blank("Loading...");
    } catch {
      surface.handle = surface.doc = surface.lease = null; // on its way to another page, or of another origin
      return null;
    }
  }

  // The surface page in that window is loaded again if it still isn't running. That also ends a request that nothing
  // comes for. Another page, and one that a viewer can have, stays.
  _loadAgain(w) {
    try {
      if (isSurfaceNotRunning(w)) w.location.reload();
    } catch {
      // of another origin
    }
  }

  // Whether the surface page is in that window, loaded but for its script, which was refused.
  _isWithoutScript(w) {
    try {
      const { document: doc } = w;
      if (doc.readyState !== "complete" || doc.querySelector(".surface-page")) return false;
      return isSurfaceNotRunning(w);
    } catch {
      return false;
    }
  }

  // Waits for the window's page, PAGE_MS at most. known: { doc, leaving } of a window the page didn't come in before,
  // as it was when the host was asked (`asked`, ms since 1970). That document, and once one without its script, is
  // loaded again after SCRIPT_MS (OLD_MS for an older one), unless the window is being sent to a page by then: the
  // host's navigation wins.
  async _adopt(surface, wanted, { asked = 0, known = null } = {}) {
    const w = surface.window;
    const until = Date.now() + SurfaceManager.PAGE_MS;
    // The page in the window that is to be loaded again.
    const { SCRIPT_MS, OLD_MS } = SurfaceManager;
    let broken = known && { ...known, isKnown: true, since: Date.now(), pause: SCRIPT_MS, isDone: false };
    let again = false; // by itself
    try {
      while (wanted()) {
        if (this._gone(w)) surface.state = "closed";
        else if (this._isTakenMeanwhile(surface)) {
          this._yield(surface);
          return;
        } else if (this._takeOver(surface)) {
          stuck.delete(w);
          surface.loading = false;
          this._ready(surface);
          return;
        } else if (Date.now() > until) {
          surface.state = "failed";
          surface.late = true;
          stuck.set(w, documentOf(w));
          console.warn("[screens] the window of screen", surface.screen.id, "has not loaded the surface page");
        } else {
          if (broken && broken.doc !== documentOf(w)) {
            broken.leaving.off();
            broken = null;
          }
          if (!broken && !again && this._isWithoutScript(w)) {
            const pause = w.performance.timeOrigin < asked ? OLD_MS : SCRIPT_MS;
            broken = { doc: documentOf(w), leaving: watchLeaving(w), since: Date.now(), pause, isDone: false };
            stuck.set(w, broken.doc);
          }
          const isDue = broken && !broken.isDone && Date.now() - broken.since >= broken.pause;
          if (isDue && !broken.leaving.left) {
            broken.isDone = true;
            again = again || !broken.isKnown;
            this._loadAgain(w);
          }
        }
        if (surface.state !== "opening") {
          surface.loading = false;
          this._sectionsLate();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      if (broken) broken.leaving.off();
    }
  }

  // The page in a window that was given up is there after all: its script took long, or the reader has reloaded it.
  // Nobody asked for it: only a window that no other page has opened since, and each document once.
  _isThereLate(surface) {
    const { window: w } = surface;
    if (surface.state !== "failed" || !surface.late || this._yielded || this._gone(w) || !isOpener(w)) return false;
    const page = surfaceOf(w);
    return !!page && page.version === 1 && !page.owned && surface.lateDoc !== documentOf(w);
  }

  // Whether another viewer has the window that this one gave up.
  _isOthers(surface) {
    if (surface.state !== "failed" || this._gone(surface.window)) return false;
    const page = surfaceOf(surface.window);
    return !!page && page.owned;
  }

  // The same while its page is waited for: another page has opened it since, and has it.
  _isTakenMeanwhile(surface) {
    const page = surfaceOf(surface.window);
    return !!page && page.owned && surface.isOpener && !isOpener(surface.window);
  }

  _yield(surface) {
    this._forgetWindow(surface);
    surface.loading = false;
    surface.state = "taken";
    this._yielded = true;
    if (surface.section) this._sectionsLate();
    else this._changed();
  }

  // The same as when "Open screen" is clicked, but that the host isn't asked: the window is there.
  _takeLate(surface) {
    const attempt = ++surface.attempt;
    surface.state = "opening";
    surface.late = false;
    surface.lateDoc = documentOf(surface.window);
    surface.loading = true;
    this._changed();
    if (!surface.section) this._relay(); // the study was not hung on it
    this._adopt(surface, () => this._wants(surface, attempt));
  }

  // Another viewer has the window now, and calls this as it takes it, before it shows anything: whatever this page has
  // in it goes at once, and nothing more is drawn there.
  _lost(surface, lease) {
    if (surface.lease !== lease) return;
    const { filled } = surface;
    this._release(surface);
    this._forgetWindow(surface);
    surface.state = "taken";
    this._yielded = true;
    if (filled) this._windowGone();
    else this._sectionsLate();
  }

  _ready(surface) {
    surface.state = "ready";
    this._listenFocus(surface);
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

  _forgetWindow(surface) {
    if (surface.window && holders.get(surface.window) === this._token) holders.delete(surface.window);
    surface.window = surface.lateDoc = null;
  }

  // Unless it is another viewer's by now.
  _closeWindow(surface) {
    closeIfFree(surface.window, this._token);
    this._forgetWindow(surface);
  }

  // Whether this viewer may draw in its window now.
  _live(surface) {
    return surface.state === "ready" && !!surface.handle && surface.handle.live && !this._gone(surface.window);
  }

  // Those that show the study.
  filled() {
    return this.surfaces.filter((s) => s.filled && this._live(s));
  }

  // ---- the study ----

  // The study that is open, before anything of it is drawn.
  setStudy(entry) {
    this.entry = entry;
    if (this.surfaces.length) this._guard();
  }

  // With other windows, every one of them, this page's included, is checked; without, the page opens what it is given.
  _guard() {
    this.grid.studyGuard = (candidate) => this._refusal(candidate);
    this.onChecked();
  }

  // Why that study may not be shown, "" when it may.
  _refusal(candidate) {
    if (!candidate || !this.entry) return smRules.refusedText(t("no study is open"));
    return smRules.studyRefusal(this.source, this.entry, candidate);
  }

  // The study is hung in this page's window: the others get theirs. hanging: { screen(n) -> { layout, assignments } |
  // null, apply(controller, assignment) -> Promise }.
  start(hanging) {
    this.hanging = hanging;
    // Linked: a study that opens brings the set up, once.
    if (this.linked && this._raisedFor !== this.entry) {
      this._raisedFor = this.entry;
      this.focusAll();
    }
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
    const planned = surface.section && this.hanging ? this.hanging.screen(surface.section, surface.id) : null;
    if (!planned || !Array.isArray(planned.assignments)) return null;
    const known = DV.ViewportGrid.PANE_COUNT_BY_LAYOUT[planned.layout];
    return { layout: known ? planned.layout : "1x1", assignments: planned.assignments };
  }

  async _fill(surface) {
    if (surface.filled || !this._live(surface) || !this.entry) return;
    const planned = this._planFor(surface) || { layout: "1x1", assignments: [] };
    surface.filled = true;
    surface.isHanging = true; // from its first pane on, until they have their series
    try {
      // The toolbar's copy, the patient, the panes: in this order, so that no image is there before its patient.
      this._mirror(surface);
      this._show(surface);
      this.grid.setSurfaceCalibration(surface.id, surface.screen.mmPerPx);
      this.grid.addSurface(surface.id, surface.handle.container, planned.layout);
    } catch (error) {
      console.warn("[screens] screen", surface.screen.id, "could not be filled:", reason(error));
      surface.isHanging = false;
      this._release(surface);
      surface.state = "failed";
      this._sectionsLate();
      return;
    }
    surface.hungLayout = planned.layout;
    this._changed();
    try {
      await this._applyPanes(surface, planned.assignments);
    } finally {
      surface.isHanging = false;
      this._changed();
    }
  }

  _show(surface) {
    const studyUid = this.entry.studyInstanceUID;
    surface.lease.studyUid = studyUid;
    surface.handle.show({
      studyUid,
      patient: SurfaceManager.patientLine(this.entry.metadata, (date) => DVDateFormat.format(date)),
      details: SurfaceManager.patientDetails(this.entry.metadata),
    });
  }

  // The host's theme, on the window's own element; a font has its own widths.
  _paint({ window: w, handle, mirror }) {
    if (!handle || this._gone(w) || !DV.viewerConfig) return;
    DV.viewerConfig.paintWindow(handle.root);
    if (mirror && mirror.overflow) mirror.overflow.layout();
  }

  _showAll() {
    DV.eachOne(this.filled(), "whose study a screen shows", (surface) => this._show(surface));
  }

  // The metadata of a study changed: who it is, in every window, and what may be shown beside it.
  metadataChanged() {
    if (this._stopped || !this.entry) return;
    this._showAll();
    this._audit();
  }

  // Never rejects. reservedOnly: only the panes that still wait for a prior; only(assignment, controller): only those.
  // What the reader put in a pane stays.
  _applyPanes(surface, assignments, { reservedOnly = false, only = null } = {}) {
    if (!this._live(surface)) return Promise.resolve();
    return Promise.all(
      this.grid.surfaceControllers(surface.id).map((controller, i) => {
        const assignment = assignments[i] || { empty: true };
        if (controller.userAssigned || (reservedOnly && !controller.isReserved)) return null;
        if (only && !only(assignment, controller)) return null;
        return this.hanging.apply(controller, assignment).catch((error) => {
          console.warn("[screens] a series was not shown on screen", surface.screen.id, reason(error));
        });
      }),
    );
  }

  // The hanging plan changed: the prior is known (reservedOnly), the reader picked a protocol, or there are other
  // screens. A screen whose layout is another one now is laid out again; keepLayout: it is left as it is. A window not
  // filled yet takes the plan then.
  hangingChanged({ reservedOnly = false, only = null, keepLayout = false } = {}) {
    if (this._stopped || !this.hanging) return Promise.resolve();
    const filling = [];
    DV.eachOne(this.surfaces, "what hangs on a screen", (surface) => {
      if (!surface.filled || !this._live(surface)) return;
      const planned = this._planFor(surface);
      if (!planned) return;
      const other = planned.layout !== surface.hungLayout;
      if (other && keepLayout) return;
      if (other) {
        this.grid.setSurfaceLayout(surface.id, planned.layout, { autoFill: false });
        surface.hungLayout = planned.layout;
      }
      filling.push(this._applyPanes(surface, planned.assignments, other ? {} : { reservedOnly, only }));
    });
    return Promise.all(filling);
  }

  // ---- while it is open ----

  // Four times a second.
  _check() {
    if (this._stopped) return;
    // The host took the viewer's element out of its page without close(): as if the page were gone.
    const out = !!DV.root && !DV.root.isConnected;
    if (out !== this._out) {
      this._out = out;
      if (out) {
        this._letGo();
        this._changed();
      } else this._openAll().then(() => this._relay());
    }
    if (out) return;
    DV.eachOne(this.surfaces, "a screen that was looked at", (surface) => {
      if (this._isOthers(surface)) this._yield(surface);
      else if (this._isThereLate(surface)) this._takeLate(surface);
      if (surface.state !== "ready") return;
      if (this._gone(surface.window) || !surface.handle.live) {
        const state = this._gone(surface.window) ? "closed" : "taken";
        this._release(surface);
        this._forgetWindow(surface);
        surface.state = state;
        if (state === "taken") this._yielded = true;
        if (state === "closed" && this.linked) {
          this._setClosed("reader", surface);
          return;
        }
        this._windowGone();
      } else if (!this._sameDocument(surface)) {
        this._release(surface);
        surface.state = "opening";
        surface.loading = true;
        const { attempt } = surface;
        this._changed();
        this._adopt(surface, () => this._wants(surface, attempt));
      }
    });
    this._audit();
  }

  _windowGone() {
    this._changed();
    this.onWindowClosed();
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
    DV.eachPane(this.grid.controllers, "what may be shown", (controller) => {
      const { studyEntry } = controller;
      const refusal = studyEntry && this._refusal(studyEntry);
      if (refusal) controller.refuseShown(refusal);
      else if (!studyEntry && controller.refused) this._askAgain(controller);
      const overlay = controller._fusion && controller._fusion.overlay;
      const why = overlay && this._refusal(overlay.studyEntry);
      if (why) {
        controller._fusion.removeOverlay();
        controller.setStatusText(why);
      }
    });
    this.onChecked();
  }

  // A pane that says why a study isn't in it: the reason goes when the study may be shown, and what the reader had there
  // comes back. What a protocol had there is the protocol's to fill (HangingController.metadataChanged).
  _askAgain(controller) {
    const { refused } = controller;
    const refusal = this._refusal(refused.entry);
    if (refusal) {
      controller.updateRefusal(refusal);
      return;
    }
    controller.endRefusal();
    if (!refused.series) return;
    const { studyInstanceUID, seriesList } = refused.entry;
    const same = seriesList.findIndex((s) => s.seriesInstanceUID === refused.series.seriesInstanceUID);
    const index = seriesList.includes(refused.series) ? seriesList.indexOf(refused.series) : same;
    if (index < 0) return;
    this.grid.activateSeriesInPane(this.grid.controllers.indexOf(controller), studyInstanceUID, index).catch((error) => {
      console.warn("[screens] a series was not shown again:", reason(error));
    });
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
    const { toolbar, tools, status } = surface.handle;
    surface.mirror = new DV.ToolbarMirror({
      ownerDoc: document,
      surfaceWin: surface.window,
      slots: { toolbar, tools, status },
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
    if (!this._live(surface) || !DV.ViewportGrid.PANE_COUNT_BY_LAYOUT[layout]) return;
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

  // Blanks the surface, takes this page's parts out of it and gives it back. Its window stays, and so does
  // surface.window. What is under way for it isn't wanted any more. -> the promise that it is seen to be blank, or null.
  _release(surface) {
    let cover = null;
    const quietly = (fn) => {
      try {
        fn();
      } catch (error) {
        console.warn("[screens] a part of screen", surface.screen.id, "did not close cleanly:", reason(error));
      }
    };
    surface.attempt++;
    surface.flight = null;
    surface.loading = false;
    if (surface.lease) surface.lease.studyUid = null;
    if (surface.handle) quietly(() => (cover = surface.handle.blank(t("Waiting for the viewer...")) || null));
    if (surface.mirror) quietly(() => surface.mirror.destroy());
    quietly(() => this.grid.removeSurface(surface.id));
    quietly(() => this.grid.setSurfaceCalibration(surface.id, null));
    if (surface.doc) {
      quietly(() => this.grid.detachDocument(surface.doc));
      quietly(() => DV.GpuSharedContext.release(surface.doc));
    }
    if (surface.window) quietly(() => this.source.unwatchActivity(surface.window));
    if (surface.focusOff) quietly(() => surface.focusOff());
    surface.focusOff = null;
    if (surface.handle) quietly(() => surface.handle.release());
    surface.mirror = surface.handle = surface.doc = surface.lease = null;
    surface.filled = false;
    surface.hungLayout = null;
    return cover;
  }

  // Closes its window, for good; one that is still to come too.
  _drop(surface) {
    this._release(surface);
    surface.state = "closed";
    this._closeWindow(surface);
  }

  // The page goes, or may: every window is blank, and waits for this page (back from the browser's cache) or the next.
  _letGo(onCover = () => {}) {
    for (const surface of this.surfaces) {
      const cover = this._release(surface);
      if (cover) onCover(surface, cover);
      if (surface.state === "ready") surface.state = "opening";
    }
  }

  // Every window shows nothing of the study from now on; close() follows. Never throws.
  blank() {
    for (const { handle, screen } of this.surfaces) {
      try {
        if (handle) handle.blank(t("Waiting for the viewer..."));
      } catch (error) {
        console.warn("[screens] screen", screen.id, "could not be blanked:", reason(error));
      }
    }
  }

  // The viewer closes; -> its LeftWindows: they stay open, blank, until somebody calls close() of it. The windows go
  // blank first: what is called after that is the host's, and may throw.
  close() {
    if (this._stopped) return this._left;
    this._stopped = true;
    const left = (this._left = new LeftWindows(this._token));
    Object.assign(left, { yielded: this._yielded, dismissed: this._barDismissed });
    clearInterval(this._poll);
    const states = new Map(this.surfaces.map((s) => [s, s.state]));
    this._letGo((surface, cover) => left.covers.push({ window: surface.window, cover }));
    for (const surface of this.surfaces) {
      const { window: own, given } = surface;
      const w = this._gone(own) ? given : own;
      left.screens.set(surface.screen.id, { window: w, state: states.get(surface) });
      left.add(w);
      this._forgetWindow(surface);
    }
    // What was left to this one and not asked for yet goes on to the next.
    for (const id of this._before ? [...this._before.screens.keys()] : []) {
      const was = this._before.take(id);
      left.screens.set(id, was);
      left.add(was.window);
    }
    this._before = null;
    this.surfaces = [];
    stuck.clear();
    this.grid.studyGuard = null;
    this.entry = this.hanging = null;
    if (this._bar) this._bar.remove();
    this._bar = null;
    for (const off of this._off.splice(0)) {
      try {
        off();
      } catch (error) {
        console.warn("[screens] the host did not take a listener off:", reason(error));
      }
    }
    return this._left;
  }

  // Closes every window; the viewer goes on in its own. by: "host" (session.windows.closeAll()) or "reader" (linked: the
  // reader closed `screen`).
  closeAll(by = "host", screen = null) {
    const had = this.surfaces.some((s) => s.window && !this._gone(s.window)) || (!!this._before && this._before.windows.size > 0);
    this._closeGone();
    this.surfaces.forEach((surface) => this._drop(surface));
    this.surfaces = [];
    this._changed();
    this.onWindowClosed();
    if (had || by === "reader") this._tellSetClosed(by, screen);
  }

  _tellSetClosed(why, screen) {
    try {
      this.onSetClosed(screen ? { reason: why, screen } : { reason: why });
    } catch (error) {
      console.warn("[screens] a listener of the windows' closing threw:", reason(error));
    }
  }

  // Linked: the reader closed one window of the set, which closes the others. Every screen stays without a window
  // (state "closed", no bar): "Open screens" isn't offered for a set the reader closed; the next study of the session
  // opens them again.
  _setClosed(by, surface) {
    const index = this.surfaces.indexOf(surface);
    const screen = `Screen ${(index < 0 ? 0 : index) + 2}`; // for the host (windows-closed): never in the viewer's language
    for (const s of this.surfaces) {
      if (s === surface) continue;
      this._release(s);
      s.state = "closed";
      this._closeWindow(s);
    }
    this._changed();
    this.onWindowClosed();
    this._tellSetClosed(by, screen);
  }

  // ---- coming to the front together ----

  // Brings every window of the set up: the other screens' first, this page's last, so that a set behind another
  // application comes back with the reader's window in front. first: a window to focus last instead (the one the
  // reader clicked). The focus events this causes are not the reader's.
  focusAll(last = window) {
    this._raising = Date.now() + SurfaceManager.RAISE_MS;
    // The host's own windows first: what the reader brought up comes last, and keeps the keyboard.
    if (this.station && !this._yielded && this.surfaces.length) this.station.focus();
    const order = [...this.openWindows(), window].filter((w) => w !== last);
    order.push(last);
    for (const w of order) {
      try {
        if (!w.closed) w.focus();
      } catch {
        // gone, or of another origin
      }
    }
  }

  // A window of the set got the focus. Linked: the set came back from behind another application, and the others come
  // with it. A move from one window of the set to another (a focus within MOVE_MS of a blur in the set) brings nothing
  // up: the reader's screens are all in view, and each focus() would make a title bar blink. A focus that focusAll()
  // caused, or one soon after, isn't the reader's (no ping-pong between the windows). Nor is one during a drag of a
  // series onto another screen: the windows stay as they are under the pointer until it is dropped.
  // Whether it is a move is decided DECIDE_MS after the focus, from a blur within MOVE_MS before or after it, whichever
  // order the platform tells them in. The page's own focus coming back from an iframe in it is a move too.
  _focused(w) {
    if (!this.linked || this._stopped || Date.now() < this._raising) return;
    const fromFrame = w === window && this._inFrame;
    this._inFrame = false;
    if (fromFrame) return;
    if (typeof DV.currentThumbnailDrag === "function" && DV.currentThumbnailDrag()) return;
    const at = Date.now();
    clearTimeout(this._deciding);
    this._deciding = setTimeout(() => {
      if (this._stopped || Date.now() < this._raising) return;
      if (Math.abs(this._blurred - at) <= SurfaceManager.MOVE_MS) return;
      if (!this.openWindows().length) return;
      this.focusAll(w);
    }, SurfaceManager.DECIDE_MS);
  }

  _blur() {
    this._blurred = Date.now();
  }

  _listenFocus(surface) {
    const w = surface.window;
    if (!w || surface.focusOff) return;
    const onFocus = () => this._focused(w);
    const onBlur = () => this._blur();
    try {
      w.addEventListener("focus", onFocus);
      w.addEventListener("blur", onBlur);
      surface.focusOff = () => {
        try {
          w.removeEventListener("focus", onFocus);
          w.removeEventListener("blur", onBlur);
        } catch {
          // gone
        }
      };
    } catch {
      // of another origin
    }
  }

  // ---- what the host and the reader see ----

  list() {
    const stateOf = (s) => {
      if (!s.window || !["ready", "opening"].includes(s.state) || this._gone(s.window)) return "closed";
      return s.handle && s.handle.showing ? "open" : "blank";
    };
    const there = this.surfaces.map((s) => ({ screenId: s.screen.id, state: stateOf(s) }));
    return this._before ? [...there, ...this._before.list()] : there; // the host hasn't named its screens yet
  }

  // The windows on other screens that are open now (opening or ready), for a cover over all of them.
  openWindows() {
    return this.surfaces
      .filter((s) => s.window && ["ready", "opening"].includes(s.state) && !this._gone(s.window))
      .map((s) => s.window);
  }

  _changed() {
    this._say();
    this._renderBar();
    this.onChanged();
  }

  // Once it is known what became of every screen, and when that changes.
  _say() {
    const states = this.surfaces.map((s) => s.state);
    if (this._stopped || this._out || states.includes("opening")) return;
    const line = SurfaceManager.supportLine(states, !!this.station);
    if (line !== this._said) console.log(`[screens] ${line}`);
    this._said = line;
  }

  // "Open screens" (a click): every screen without a window. Where windows are blocked a click may open only one, and
  // the bar stays for the rest.
  openScreens() {
    const missing = this.surfaces.filter((s) => ["blocked", "failed", "closed", "taken"].includes(s.state));
    this._yielded = false;
    const outside = missing.some((s) => !s.section);
    const opened = Promise.all(missing.map((s) => this._open(s)));
    // A screen that the study was not hung on is part of it now.
    if (outside) opened.then(() => this._relay());
    this._renderBar();
  }

  _renderBar() {
    if (this._stopped) return;
    // Linked: a window the reader closed closed the set, which the bar doesn't tell of; a blocked one it does.
    const told = this.surfaces.map((s, i) => ({ name: SurfaceManager.screenName(i), state: s.state }))
      .filter((s) => !(this.linked && s.state === "closed"));
    const model = SurfaceManager.barModel(told);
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
    const gone = told.filter((s) => s.state !== "ready" && s.state !== "opening");
    const label = gone.length > 1 ? t("Open screens") : t("Open {screen}", { screen: gone[0].name.toLowerCase() });
    const open = make("button", "btn btn-warning btn-sm surface-bar-open", label, bar);
    open.addEventListener("click", () => this.openScreens());
    if (model.help) {
      const help = make("button", "btn btn-default btn-sm surface-bar-howto", t("How to allow"), bar);
      help.addEventListener("click", () => {
        this._barHelp = !this._barHelp;
        this._renderBar();
      });
    }
    const close = make("button", "close surface-bar-close", "×", bar);
    close.setAttribute("aria-label", t("Dismiss"));
    close.addEventListener("click", () => {
      this._barDismissed = model.text;
      this._renderBar();
    });
    if (this._barHelp && model.help) {
      const help = t("Allow pop-up windows for {host} in the browser's settings for this site, then open the screens.", { host: window.location.host });
      make("div", "surface-bar-help", help, bar);
    }
    const layer = DV.layerOf(document);
    (layer.querySelector(".viewer-shell") || layer).prepend(bar); // a row of its own: it covers nothing
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { SurfaceManager };

// What other files use.
Object.assign(DV, { SurfaceManager });
})((globalThis.DV = globalThis.DV || {}));
