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
    const isShown = (c) => !c.destroyed && c.showsItsContent;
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

// What other files use.
Object.assign(DV, { LoadEvents });
if (typeof module !== "undefined" && module.exports) module.exports = { LoadEvents };
})((globalThis.DV = globalThis.DV || {}));
