/**
 * LayoutState - what is on the screens, as data: session.layout and "layout-changed" (docs/viewer-host-contract.md
 * section 8, docs/viewer.md "Layout"). One per session, over its grid, its hanging and its windows.
 *
 *   get() -> { screens: [{ screenId, rows, cols, panes: PaneState[] }], active: { screenId, pane }, protocol? }
 *       the page's own window first, then every other window that shows the study. No screens before it is laid out
 *   set(state) -> Promise<state as applied>
 *       lays out the screens that are named and there, pane by pane; the others stay as they are. The panes are the
 *       reader's then, and no protocol is in force; what one has begun on the other screens is finished. Resolves once
 *       every pane has its series, its pixels may come later
 *   applyProtocol(id) -> Promise<state as applied>    as the Protocol menu does
 *   A PaneState: { study?, series?, sop?, frame? (from 0, of a file with several), view, state }
 *       view   "stack", "tiles", "slide", "document", "axial", "coronal", "sagittal", "oblique" or "3d"
 *       state  "empty", "waiting" (for a prior, or an image that isn't here), "ready" (a picture is shown; of "tiles" all of
 *              them) or "failed"
 *
 * Pure helpers are static (gridFor, paneState) for node tests (test/layout.test.js).
 */
(function (DV) {
const NOTIFY_MS = 100;
const INPUTS = ["pointerdown", "wheel", "keydown"]; // what a reader does to a pane, or to the tools for the active one
const MODIFIERS = ["Alt", "Shift", "Control", "Meta"]; // pressed alone they do nothing, and Alt+Tab begins with one
const PLANES = ["axial", "coronal", "sagittal", "3d"];

function abortError() {
  return Object.assign(new Error("the viewer was closed"), { name: "AbortError" });
}

const shapeOf = (layout) => {
  const [rows, cols] = String(layout || "1x1").split("x").map(Number);
  return { rows, cols };
};

class LayoutState {
  // The smallest of `layouts` ("RxC") with at least these rows and columns; the largest there is when none has.
  static gridFor(rows, cols, layouts) {
    const size = (name) => {
      const s = shapeOf(name);
      return s.rows * s.cols;
    };
    const sorted = [...layouts].sort((a, b) => size(a) - size(b));
    const fits = sorted.find((name) => shapeOf(name).rows >= rows && shapeOf(name).cols >= cols);
    return fits || sorted[sorted.length - 1];
  }

  // A pane (ViewportController) as a PaneState.
  static paneState(c) {
    if (!c.studyEntry || !c.selectedSeries) {
      const waiting = c.isReserved && (c.reservedMessage || c.waitsForSeries);
      return { view: "stack", state: waiting ? "waiting" : c.loadFailed ? "failed" : "empty" };
    }
    const mpr = c.mprController && c.mprController.active;
    const view = mpr ? c.mprController.currentView : DV.ViewportKinds.viewportKindOf(c);
    const inst = view === "slide" ? c.slideBaseInstance() : c.getSelectedImageInstance() || c.shownDocument();
    const out = {
      study: c.studyEntry.studyInstanceUID,
      series: (inst && inst.seriesInstanceUID) || c.selectedSeries.seriesInstanceUID,
      view,
      state: c.loadFailed ? "failed" : c.pictureShown ? "ready" : "waiting",
    };
    // A plane or a volume is of the whole series.
    if (inst && inst.sopInstanceUID && !mpr) out.sop = inst.sopInstanceUID;
    if (out.sop && view !== "slide" && DV.getFrameCountForInstance(inst) > 1) out.frame = c.selectedFrameIndex;
    return out;
  }

  // surfaces: the session's SurfaceManager; onChange(state): after a change, at most one per NOTIFY_MS.
  constructor({ grid, hanging, surfaces, studyStore, onChange }) {
    this.grid = grid;
    this.hanging = hanging;
    this.surfaces = surfaces;
    this.studyStore = studyStore;
    this.onChange = onChange || (() => {});
    this._open = false;
    this._closed = false;
    this._timer = null;
    this._last = "";
    this._waiting = new Set();
    // pane -> {wanted, generation, shown?}: a series that set() asked for and the storage hasn't listed yet; with `shown`, an
    // image of the series that is there: the header of that image hasn't come, and the pane shows `shown` ({view, sop,
    // attempt}) meanwhile. Until the reader does anything with the pane (_onInput): the picture is theirs then, and the
    // entry is marked isEnded. isLoading: the pane has its series and _setPane still waits for its first picture.
    this._later = new Map();
    this._heard = new Map(); // document -> the targets that _onInput listens at, only while such an image is waited for
    this._onInput = (event) => this._endWait(event);
    this._turns = new WeakMap(); // pane -> what it is filled for now: {attempt}, one of its own for each _setPane()
    this._released = 0; // how much of hanging.generation is set()'s own doing
    this._opened = new Promise((resolve, reject) => {
      this._settle = { resolve, reject };
    });
    this._opened.catch(() => {}); // nobody may ask
  }

  // The study is laid out.
  open() {
    this._open = true;
    this._settle.resolve();
    this.changed();
  }

  // It could not be opened.
  fail(error) {
    this._settle.reject(error);
  }

  close() {
    this._closed = true;
    clearTimeout(this._timer);
    this._settle.reject(abortError());
    for (const check of [...this._waiting]) check();
    this._later.clear();
    this._listen();
    this.grid = this.hanging = this.surfaces = this.studyStore = null;
  }

  // Another number once a protocol was chosen, or the study was hung again: not after a set().
  get _hanging() {
    return this.hanging.generation - this._released;
  }

  // Something of the layout may be another now.
  changed() {
    if (this._closed || !this._open) return;
    for (const check of [...this._waiting]) check();
    for (const [controller, { generation }] of [...this._later]) {
      if (controller.destroyed || generation !== this._hanging) this._later.delete(controller);
    }
    this._listen();
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      const state = this.get();
      const text = JSON.stringify(state);
      if (text === this._last) return;
      this._last = text;
      this.onChange(state);
    }, NOTIFY_MS);
  }

  // The windows that show the study: [{ screenId, id (the grid's) }].
  _windows() {
    const main = { screenId: this.surfaces.primary.id, id: DV.ViewportGrid.MAIN_SURFACE };
    return [main, ...this.surfaces.filled().map((s) => ({ screenId: s.screen.id, id: s.id }))];
  }

  get() {
    if (this._closed || !this._open) {
      return { screens: [], active: { screenId: this._closed ? "main" : this.surfaces.primary.id, pane: 0 } };
    }
    const active = this.grid.activeController;
    const out = { screens: [], active: null };
    for (const { screenId, id } of this._windows()) {
      const panes = this.grid.surfaceControllers(id);
      const shape = shapeOf(this.grid.surfaces.get(id).layout);
      out.screens.push({ screenId, ...shape, panes: panes.map(LayoutState.paneState) });
      if (panes.includes(active)) out.active = { screenId, pane: panes.indexOf(active) };
    }
    if (!out.active) out.active = { screenId: out.screens[0].screenId, pane: 0 };
    const { protocol } = this.hanging;
    if (protocol) out.protocol = { id: String(protocol.id), name: String(protocol.name || "") };
    return out;
  }

  async _ready() {
    if (this._closed) throw abortError();
    await this._opened;
    if (this._closed) throw abortError();
  }

  // Once holds() is true, looked at after every change, or `work` has ended.
  async _until(holds, work) {
    let check = null;
    const held = new Promise((resolve) => {
      check = () => {
        if (this._closed || holds()) resolve();
      };
    });
    this._waiting.add(check);
    check();
    await Promise.race([held, Promise.resolve(work).catch(() => {})]);
    this._waiting.delete(check);
    if (this._closed) throw abortError();
  }

  async set(state) {
    if (!state || !Array.isArray(state.screens)) throw new TypeError("layout.set needs a LayoutState");
    await this._ready();
    const windows = this._windows();
    const at = (screenId) => windows.find((w) => w.screenId === String(screenId));
    // The screens that aren't named stay as they are: what their panes wait for stays awaited, and what a protocol has begun
    // there is finished.
    const named = state.screens.map((screen) => at(screen && screen.screenId)).filter(Boolean);
    const { generation } = this.hanging;
    this.hanging.release(named.map(({ id }) => id));
    this._released += this.hanging.generation - generation;
    const work = [];
    const selected = [];
    for (const screen of state.screens) {
      const win = at(screen && screen.screenId);
      if (!win) continue;
      const layouts = Object.keys(DV.ViewportGrid.PANE_COUNT_BY_LAYOUT);
      const layout = LayoutState.gridFor(Number(screen.rows) || 1, Number(screen.cols) || 1, layouts);
      if (this.grid.surfaces.get(win.id).layout !== layout) {
        if (win.id === DV.ViewportGrid.MAIN_SURFACE) this.grid.setLayout(layout, { autoFill: false });
        else this.grid.setSurfaceLayout(win.id, layout, { autoFill: false });
      }
      const panes = Array.isArray(screen.panes) ? screen.panes : [];
      // The pane's number among those asked for: a grid with more columns has others in between.
      this.grid.surfaceControllers(win.id).forEach((controller, i) => {
        const wanted = LayoutState.paneAt(i, shapeOf(layout).cols, screen, panes);
        const pane = { done: false };
        selected.push(pane);
        work.push(
          this._setPane(controller, wanted, () => {
            pane.done = true;
            this.changed();
          }).finally(() => {
            pane.done = true;
            this.changed();
          }),
        );
      });
    }
    const active = state.active && at(state.active.screenId);
    const controller = active && this.grid.surfaceControllers(active.id)[Number(state.active.pane) || 0];
    if (controller) this.grid.setActiveIndex(this.grid.controllers.indexOf(controller));
    await this._until(() => selected.every((pane) => pane.done), Promise.allSettled(work));
    return this.get();
  }

  // What was asked for in cell `i` of a grid with `cols` columns, by a screen of screen.cols.
  static paneAt(i, cols, screen, panes) {
    const askedCols = Math.max(1, Number(screen.cols) || 1);
    const row = Math.floor(i / cols);
    const col = i % cols;
    return (col < askedCols && panes[row * askedCols + col]) || null;
  }

  // Whether the image `sop` is in the study's series.
  static holds(entry, sop) {
    return !!entry && entry.seriesList.some((series) => (series.instances || []).some((inst) => inst.sopInstanceUID === String(sop)));
  }

  // -> a function that tells whether the pane was filled anew since: by a newer _setPane(), a protocol, or the reader or an
  // extension (claimForReader). A load of this pane's own turn claims it too: turn.attempt is the number of that.
  _staleness(controller) {
    const turn = this._turns.get(controller);
    const { _hanging: hanging } = this;
    return () => this._closed || this._turns.get(controller) !== turn || this._hanging !== hanging || controller._readerAttempt !== turn.attempt;
  }

  // Never rejects: a pane that can't show what was asked says so itself. onSelected(): its series is set. What fills the pane
  // last counts: once something else has, this does nothing more, however late its study or its picture comes.
  async _setPane(controller, wanted, onSelected) {
    const turn = { attempt: controller._readerAttempt };
    this._turns.set(controller, turn);
    const isStale = this._staleness(controller);
    this._later.delete(controller);
    this._listen();
    if (!wanted || !wanted.series) {
      if (controller.studyEntry || controller.isReserved) {
        controller.showReserved("");
        controller.clearReserved();
      }
      controller.userAssigned = true;
      return;
    }
    let waits = null;
    try {
      const entry = await this.studyStore.getOrLoadStudy(String(wanted.study || this.hanging.entry.studyInstanceUID));
      if (this._closed || controller.destroyed || isStale()) return;
      const list = entry.seriesList;
      const index = DV.findSeriesIndexForInstance(list, String(wanted.series), wanted.sop ? String(wanted.sop) : null);
      if (index < 0 && this._mayCome(entry, wanted.series)) {
        controller.showReserved("Waiting for the series", { waits: true });
        controller.userAssigned = true;
        this._later.set(controller, { wanted, generation: this._hanging });
        return;
      }
      if (index < 0) throw new Error("This series is not in the study");
      const mpr = controller.mprController;
      const plane = PLANES.includes(wanted.view) ? wanted.view : null;
      if (mpr.active && !plane) controller.exitMpr();
      if (!(controller.studyEntry === entry && controller.seriesIndex === index)) {
        const pane = this.grid.controllers.indexOf(controller);
        const loading = this.grid.activateSeriesInPane(pane, entry.studyInstanceUID, index);
        turn.attempt = controller._readerAttempt;
        // From here on the reader works with this series, also before its first picture is drawn.
        waits = this._hearReader(controller, wanted);
        const there = () => controller.studyEntry === entry && controller.seriesIndex === index;
        await this._until(() => controller.destroyed || there(), loading);
        onSelected();
        await loading;
      } else controller.userAssigned = true;
      onSelected();
      if (this._closed || controller.destroyed || isStale() || controller.seriesIndex !== index) return;
      if (waits && waits.isEnded) return;
      if (plane) await controller.setMprView(plane);
      else {
        // A stack is no page of tiles; tiles are the reader's to open.
        if (wanted.view === "stack" && controller.tileMode && controller.tileMode.active) controller.setTileGrid("1x1");
        if (!wanted.sop) return;
        // Noted before anything is awaited: the image may come meanwhile.
        if (!LayoutState.holds(controller.studyEntry, wanted.sop)) this._waitForImage(controller, wanted);
        await this._showInstance(controller, wanted);
      }
    } catch (error) {
      if (this._closed || controller.destroyed || isStale() || error.name === "AbortError") return;
      console.warn("[layout] a pane could not show what was asked:", error.message);
      // What the pane showed before isn't what was asked for, and may be another patient's.
      const { studyEntry: entry, selectedSeries: series } = controller;
      const uid = String(wanted.study || this.hanging.entry.studyInstanceUID);
      const shown =
        entry && series && entry.studyInstanceUID === uid && series.seriesInstanceUID === String(wanted.series);
      if (!shown) controller.showInstead(error.message, error.studyEntry);
    } finally {
      this._endHearing(controller, waits);
    }
  }

  // Notes that the pane waits for the image `wanted.sop`, whose header isn't here. -> the entry of _later. It is over at once
  // when the reader holds what the pane shows: a drag that began before set() only sends its moves and its release.
  _waitForImage(controller, wanted, isLoading = false) {
    const waits = { wanted, generation: this._hanging, shown: LayoutState._shownIn(controller), isLoading };
    const isToCome = !!wanted.sop && !PLANES.includes(wanted.view) && !LayoutState.holds(controller.studyEntry, wanted.sop);
    if (isToCome && controller.isHeld) waits.isEnded = true;
    else {
      this._later.set(controller, waits);
      this._listen();
    }
    return waits;
  }

  // Listens for the reader while the pane is on its way to what was asked for. -> the entry of _later, whose isEnded tells;
  // _endHearing() takes it away.
  _hearReader(controller, wanted) {
    return this._waitForImage(controller, wanted, true);
  }

  _endHearing(controller, waits) {
    if (!waits || this._later.get(controller) !== waits) return;
    this._later.delete(controller);
    this._listen();
  }

  // Whether a series that isn't in the study yet may still be listed: the storage is still listing it.
  // Whether the series `series` of the study may yet be laid out: the listing isn't complete, or it names the series and one
  // of its instances is neither failed nor removed (its header is still to come).
  _mayCome(entry, series) {
    const { source } = this.studyStore;
    const state = source && typeof source.studyState === "function" ? source.studyState(entry.studyInstanceUID) : null;
    if (!state) return false;
    if (state.listing !== "complete") return true;
    const named = state.series instanceof Map ? state.series.get(String(series || "").split("#")[0]) : null;
    return !!named && named.total > named.failed;
  }

  static _shownIn(controller) {
    const { view, sop } = LayoutState.paneState(controller);
    return { view, sop, attempt: controller._readerAttempt };
  }

  // Whether the pane shows something else than `shown`, as one that follows a linked pane does, or was given something to show
  // (claimForReader: an extension's view.open too). One whose image was removed shows none, and hasn't been left.
  static _isLeft(controller, shown) {
    const now = LayoutState._shownIn(controller);
    return now.view !== shown.view || now.attempt !== shown.attempt || (!!now.sop && !!shown.sop && now.sop !== shown.sop);
  }

  // Listens for the reader in every document of the viewer while a pane waits for an image, and no longer. At the document,
  // before any handler of the viewer or of an extension can stop the event; and at the viewer's element, for one in a
  // closed web component, whose inside isn't seen from the document.
  _listen() {
    const isNeeded = [...this._later.values()].some(({ shown }) => shown);
    const documents = new Set(isNeeded ? this.grid.documents : []);
    for (const [doc, targets] of [...this._heard]) {
      if (documents.has(doc)) continue;
      for (const target of targets) for (const type of INPUTS) target.removeEventListener(type, this._onInput, true);
      this._heard.delete(doc);
    }
    for (const doc of documents) {
      if (this._heard.has(doc)) continue;
      const targets = [doc, DV.layerOf(doc)];
      for (const target of targets) for (const type of INPUTS) target.addEventListener(type, this._onInput, { capture: true, passive: true });
      this._heard.set(doc, targets);
    }
  }

  // The reader works on what the pane shows while it waits for an image: it stays. An input in a pane is that pane's; one
  // outside all panes (the toolbar, a menu, a shortcut) is the active pane's; one in the host's page is nobody's.
  _endWait(event) {
    const target = DV.eventElement(event);
    if (!target || (event.type === "keydown" && MODIFIERS.includes(event.key))) return;
    const path = event.composedPath();
    const isInViewer = this.grid.documents.some((doc) => path.includes(DV.layerOf(doc)));
    if (!isInViewer && event.type !== "keydown") return;
    const pane = this.grid.controllers.find((controller) => path.includes(controller.$root[0])) || this.grid.activeController;
    const waits = this._later.get(pane);
    if (!waits || !waits.shown) return;
    waits.isEnded = true;
    this._later.delete(pane);
    this._listen();
  }

  // The study was read again: a pane that waits for a series or an image which is here now shows it, unless the panes were
  // laid out anew since (another set() of its screen, a protocol), or the reader has begun with what it shows (_endWait, _isLeft).
  seriesCame() {
    if (this._closed) return;
    for (const [controller, { wanted, generation, shown, isLoading }] of [...this._later]) {
      if (isLoading) continue; // _setPane shows it, once the first picture is there
      if (shown) {
        const isLeft = controller.destroyed || generation !== this._hanging || LayoutState._isLeft(controller, shown);
        if (!isLeft && !LayoutState.holds(controller.studyEntry, wanted.sop)) continue;
        this._later.delete(controller);
        if (!isLeft) this._showInstance(controller, wanted).catch((error) => console.warn("[layout] a pane could not show the image that was asked for:", error.message)).finally(() => this.changed());
        continue;
      }
      if (controller.destroyed || generation !== this._hanging || !controller.isReserved) {
        this._later.delete(controller);
        continue;
      }
      const entry = this.studyStore.getEntry(String(wanted.study || this.hanging.entry.studyInstanceUID));
      const isHere = !!entry && DV.findSeriesIndexForInstance(entry.seriesList, String(wanted.series), wanted.sop ? String(wanted.sop) : null) >= 0;
      if (!isHere && entry && this._mayCome(entry, wanted.series)) continue;
      this._later.delete(controller);
      controller.clearReserved();
      this._setPane(controller, wanted, () => this.changed()).finally(() => this.changed());
    }
    this._listen();
  }

  async _showInstance(controller, wanted) {
    const { series, sop, frame } = wanted;
    const shown = LayoutState.paneState(controller);
    if (shown.sop === sop && (shown.frame || 0) === (Number(frame) || 0)) return;
    // Its frames count from 1.
    const study = controller.studyEntry.studyInstanceUID;
    const isStale = this._staleness(controller);
    const waits = LayoutState.holds(controller.studyEntry, sop) ? this._hearReader(controller, wanted) : null;
    try {
      await controller.applyViewState({ study, series, sop, frame: (Number(frame) || 0) + 1 }, { isStale: () => isStale() || !!(waits && waits.isEnded) });
    } finally {
      this._endHearing(controller, waits);
    }
  }

  async applyProtocol(id) {
    await this._ready();
    const { hanging } = this;
    const protocol = hanging.store.list().concat(DV.BUILTIN_PROTOCOLS).find((p) => p && p.id === id);
    if (!protocol) throw new RangeError(`there is no hanging protocol "${id}"`);
    hanging.pick(protocol);
    const placed = (controller) => {
      const planned = hanging.assignmentOf(controller);
      if (!planned || controller.userAssigned) return true;
      if (planned.pending || planned.waiting) return controller.isReserved;
      if (planned.empty) return !controller.studyEntry;
      const entry = controller.studyEntry;
      return !!entry && entry.studyInstanceUID === planned.studyUid && controller.seriesIndex === planned.seriesIndex;
    };
    await this._until(() => this.grid.controllers.every(placed), hanging.hung);
    return this.get();
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { LayoutState };

// What other files use.
Object.assign(DV, { LayoutState });
})((globalThis.DV = globalThis.DV || {}));
