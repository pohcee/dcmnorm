/**
 * LoadEvents: how far a study has come, told to the host (docs/viewer-host-contract.md section 8) through SessionEvents.
 * "study-opening" is told by whoever asks for the study (src/start.js).
 *
 *  - "first-image" and "layout-ready" are of what is on the screen: a pane says whether it shows what it is to show
 *    (ViewportController.showsItsContent), and then the frame that has it is waited for, in the pane's own window. A pane
 *    that shows something else by then is looked at again. Each is told once. A pane without a series doesn't count; one that
 *    waits for a prior, or can't show its image, is not ready. Nor is the layout while a window is being opened, whose
 *    panes are yet to come.
 *  - "study-complete", "study-incomplete" and "study-changed" are of a source that says what has come of its studies
 *    (studyState, "studychanged"), for each study that it has opened. Any other source has all of its study.
 *  - With each: {prepared, source, waited} of the study, where the source counts them (loadCounts), and {series, bytes}, how
 *    many series it has so far and how large its files are that have come, where the source says it (studyState).
 */
(function (DV) {

// Once a frame with what is drawn now has been presented in `win`: the one after next is being made then.
const presented = (win) => new Promise((resolve) => {
  win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()));
});

class LoadEvents {
  // askedAt: performance.now() when "study-opening" was told. isFilling(): whether a window on another screen is yet to get
  // its panes; lookSoon() is called when that changes.
  constructor({ events, source, grid, studyUid, askedAt, isFilling = () => false }) {
    Object.assign(this, { events, source, grid, studyUid, askedAt, isFilling });
    this.closed = false;
    this._isLaidOut = false;
    this._isFirstTold = false;
    this._isReadyTold = false;
    this._isSoon = false;
    this._look = null; // the look at the panes that runs; `isStale`: something was painted since
    this._said = new Map(); // study uid -> what was last told of its state, as a text
    source.on("studychanged", (event) => this._changed(event));
    const previous = grid.onPanesChanged;
    grid.onPanesChanged = () => {
      if (previous) previous();
      // Other panes, perhaps other windows: what was waited for may never come.
      this._look = null;
      this.lookSoon();
    };
    grid.onPanePainted = () => this.lookSoon();
  }

  _tell(name, study, detail, keep = true) {
    const counts = typeof this.source.loadCounts === "function" ? this.source.loadCounts(study) : {};
    this.events.emit(name, { study, ...detail, ...this._size(study), ...counts }, { keep });
  }

  _size(study) {
    const state = typeof this.source.studyState === "function" ? this.source.studyState(study) : null;
    if (!state || !state.series) return {};
    return { series: [...state.series.values()].filter((one) => one.total > 0).length, bytes: state.size };
  }

  /**
   * The panes are there, each with its series; those for a prior have yet to get one. instances: of the study, for a source
   * that doesn't say what has come.
   */
  laidOut(instances) {
    if (this.closed || this._isLaidOut) return;
    this._isLaidOut = true;
    this._tell("study-laid-out", this.studyUid);
    if (typeof this.source.studyState === "function") this._state(this.studyUid);
    else this._tell("study-complete", this.studyUid, { instances });
    this._lookAtPanes();
  }

  // ---- what is on the screen ----

  // The panes that are to show something.
  _panes() {
    return this.grid.controllers.filter((c) => !c.destroyed && c.isOnScreen && (c.selectedSeries || c.loadFailed || (c.isReserved && c.reservedMessage)));
  }

  // Once what is being drawn now is all there.
  lookSoon() {
    if (this._isSoon || this._isReadyTold) return;
    this._isSoon = true;
    queueMicrotask(() => {
      this._isSoon = false;
      this._lookAtPanes();
    });
  }

  async _lookAtPanes() {
    if (this.closed || !this._isLaidOut || this._isReadyTold) return;
    if (this._look) {
      this._look.isStale = true;
      return;
    }
    const isShown = (c) => !c.destroyed && c.showsItsContent && !this.grid.veiled && !c.isVeiled; // veiled: on the screen, nothing
    const panes = this._panes();
    const shown = panes.filter(isShown);
    if (!shown.length || (this._isFirstTold && (shown.length < panes.length || this.isFilling()))) return;
    const look = (this._look = { isStale: false });
    const isOver = () => this.closed || this._look !== look;
    if (!this._isFirstTold) {
      await presented(shown[0].win);
      if (isOver()) return;
      if (isShown(shown[0])) {
        this._isFirstTold = true;
        this._tell("first-image", this.studyUid, { ms: this._elapsed() });
        look.isStale = true; // the other panes have their turn
      }
    } else {
      await Promise.all([...new Set(shown.map((c) => c.win))].map(presented));
      if (isOver()) return;
      const now = this._panes();
      if (!this.isFilling() && now.length === panes.length && now.every((c) => panes.includes(c) && isShown(c))) {
        this._isReadyTold = true;
        this._tell("layout-ready", this.studyUid, { ms: this._elapsed(), priors: this._priors() });
      }
    }
    this._look = null;
    if (look.isStale) this._lookAtPanes();
  }

  // The other studies that have a pane.
  _priors() {
    const studies = this.grid.controllers.map((c) => !c.destroyed && c.studyEntry && c.studyEntry.studyInstanceUID);
    return [...new Set(studies)].filter((uid) => uid && uid !== this.studyUid);
  }

  _elapsed() {
    return Math.round(performance.now() - this.askedAt);
  }

  // ---- what has come ----

  _changed({ studyUid, added, exchanged }) {
    if (this.closed || !this._isLaidOut) return;
    if (added.size || exchanged.size) this._tell("study-changed", studyUid, { added: added.size, replaced: exchanged.size }, false);
    this._state(studyUid);
  }

  // Told when it is another than the last one that was told: complete, or over with failures that are not tried again.
  _state(studyUid) {
    const state = this.source.studyState(studyUid);
    if (!state) return;
    const isOver = state.listing === "complete" && !state.arriving && state.failed > 0 && state.failures.every((f) => !f.retrying);
    const failed = isOver ? state.failures.map((f) => f.sop).sort() : [];
    const said = state.done ? `${state.complete}` : failed.join();
    if (said === (this._said.get(studyUid) || "")) return;
    this._said.set(studyUid, said);
    for (const name of ["study-complete", "study-incomplete"]) this.events.forget(name, studyUid);
    if (state.done) this._tell("study-complete", studyUid, { instances: state.complete });
    else if (isOver) this._tell("study-incomplete", studyUid, { failed });
  }

  close() {
    this.closed = true;
    this._look = null;
    this._said.clear();
  }
}

// quiet-open (docs/viewer-host-contract.md section 8.1): an open's panes come on the screen together, and nothing is said in
// them while they wait. The grid is veiled from the start (ViewportGrid.veil: each pane is its black background, with a
// thin line once it takes a while). Once the study is laid out it is unveiled, in one task and so in the same frame in
// every window, when every pane that is to show something shows it (or says why it can't), HOLD_MS after the first one
// does, or, once MAX_MS have passed since the panes were laid out, as soon as one does. Never before a pane shows
// something: panes without a series (the study's list of images has not come yet) wait as black as the others. A pane that
// waits for a prior is not waited for.
// A pane that is still waiting when the grid is unveiled keeps its own veil (ViewportGrid.veilPane), and so does one that
// gets a series to wait for later in the open, until it shows its image or says why it can't. The open is over when every
// pane shows what it is to show, or LATE_MS after the panes were laid out: what is still waiting then says so in its pane.
class RevealGate {
  static HOLD_MS = 300;
  static MAX_MS = 2500;
  static LATE_MS = 10000;

  // isFilling(): a window on another screen is yet to get its panes.
  constructor({ grid, isFilling = () => false }) {
    Object.assign(this, { grid, isFilling });
    this.done = false;
    this._laidOut = false;
    this._timers = [];
    this._first = false;
    this._held = false; // MAX_MS have passed, or HOLD_MS after the first pane that showed something
    this._shown = new WeakSet(); // panes that showed what they are to show once: never veiled again
    grid.veil();
    const painted = grid.onPanePainted;
    grid.onPanePainted = (controller) => {
      if (painted) painted(controller);
      this.check();
    };
    const changed = grid.onPanesChanged;
    grid.onPanesChanged = () => {
      if (changed) changed();
      this.check();
    };
  }

  // The panes have their series.
  laidOut() {
    if (this.done || this._laidOut) return;
    this._laidOut = true;
    this._after(RevealGate.MAX_MS, () => this._hold());
    this._after(RevealGate.LATE_MS, () => this.reveal());
    // Each frame too: not every kind of pane says when it is drawn (a slide, tiles), and this lasts LATE_MS at most.
    const frame = () => {
      if (this.done) return;
      this.check();
      this._frame = requestAnimationFrame(frame);
    };
    frame();
  }

  _hold() {
    this._held = true;
    this.check();
  }

  check() {
    if (this.done || !this._laidOut) return;
    const panes = this.grid.controllers.filter((c) => !c.destroyed && c.isOnScreen && (c.selectedSeries || c.loadFailed) && !c.isReserved);
    // A slide is there with its first draw: its finer tiles come as they would anyway.
    const slide = (c) => c.selectedSeries && c.selectedSeries.slide && c.slideViewport && c.slideViewport.hasDrawn;
    const isReady = (c) => this._shown.has(c) || c.loadFailed || c.showsItsContent || slide(c);
    const ready = panes.filter(isReady);
    if (!this.grid.veiled) for (const c of ready) this._shown.add(c); // on the screen now
    if (this.grid.veiled) {
      if (!ready.length) return;
      if (!this._first) {
        this._first = true;
        this._after(RevealGate.HOLD_MS, () => this._hold());
      }
      if ((ready.length < panes.length || this.isFilling()) && !this._held) return;
      this._unveil(panes.filter((c) => !isReady(c)));
      return;
    }
    // Unveiled: the panes that wait keep their veil, until each shows its image.
    const waiting = panes.filter((c) => !isReady(c));
    for (const c of this.grid.controllers) if (!c.destroyed) this.grid.veilPane(c, waiting.includes(c));
    if (!waiting.length && !this.isFilling()) this.close();
  }

  // In one task: the grid in every window, but the panes that still wait.
  _unveil(waiting) {
    for (const c of waiting) this.grid.veilPane(c, true);
    this.grid.unveil();
    this.check();
  }

  // Everything, as it is: the open is over.
  reveal() {
    if (this.done) return;
    this.close();
    this.grid.unveil();
  }

  _after(ms, fn) {
    this._timers.push(setTimeout(fn, ms));
  }

  close() {
    this.done = true;
    if (this._frame) cancelAnimationFrame(this._frame);
    this._timers.forEach(clearTimeout);
    this._timers = [];
    this.grid.unveilPanes();
  }
}

// What other files use.
Object.assign(DV, { LoadEvents, RevealGate });
if (typeof module !== "undefined" && module.exports) module.exports = { LoadEvents, RevealGate };
})((globalThis.DV = globalThis.DV || {}));
