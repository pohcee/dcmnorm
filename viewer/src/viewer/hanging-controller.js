/**
 * HangingController: what the viewer hangs and when. One per ViewportGrid, owned
 * by the viewer's page: its open flow, the toolbar's Protocol menu, the panes of other screens (SurfaceManager.start's
 * `hanging`). The rules are src/viewer/hanging-protocol.js; this holds the state they run on.
 *
 *  - open: selectProtocol + planHanging with the prior pending. Current panes load at once, pane 0 first; a prior pane is
 *    reserved ("Looking for prior...", which the pane says only after a while: DV.RevealGate keeps it black with its line).
 *  - relatedSettled: selectPrior, load that prior's entry, plan again, fill only panes still reserved and not the reader's.
 *    Related studies that come while the open study has no series yet (a source where it is still arriving) have nothing to
 *    choose by: open() chooses the prior once the study has series, before it plans, so its pane is reserved from the start.
 *    A prior is only loaded when a pane of the plan needs it.
 *  - Generation: every open and menu action bumps it. A fill checks it before it activates and after each await, so a fill
 *    a newer action replaced does nothing and two activations on one pane cannot land out of order. Learning the prior is
 *    not such a step: it survives a menu action, and then fills what the newest plan still reserves.
 *  - Screens: the protocol decides every window's layout. _plan fits it to the
 *    viewer sections (fitToStation: 1 without other screens, else SurfaceManager.sections()), plans once over the fitted panes and
 *    splits the assignments by section (sectionAssignments): section 0 is the main grid, section n secondary screen n
 *    (SurfaceManager reads surfaceInput.screen(n): its layout and assignments). A matched assignment carries its pane's
 *    display rule, passed to the load (or applied to a pane already showing the series).
 *  - A prior from the related search goes on screen only as the same patient (studyRefusal; with a source that has
 *    samePatient the host says who that is), on the main grid too. One that is refused says so in the panes that were for
 *    it, with the reason; a corrected header is asked about again (metadataChanged).
 *  - A prior that the host refuses (PRIOR_REFUSED) gives way to the next one, whose pane says that there is another.
 *  - Of a source that says so (studyState) a study may have nothing to show yet: its panes stay reserved until the prior's
 *    first series comes, and seriesArrived fills what the protocol left empty.
 *  - A paired protocol (hanging-protocol.js `studies`) hangs another kind of study beside the open one: this.protocol is it
 *    as bindProtocol turned it for the open study, and "the prior" below is that other study, older or newer (_aimPrior).
 *    It is chosen by itself only once the related studies are known: where they come after the study was hung, it takes the
 *    place of the first choice if the reader has done nothing yet (_betterProtocol).
 *  - How a pane shows its series (`look`, `linked`, the overlay's look) is applied once the series shows (hanging-look.js).
 *  - A protocol that the viewer picks by itself has the open study on the main window (planSections' currentOnMain); one
 *    that the reader or the host asks for hangs what it says.
 *  - Of a study that is still arriving the series come in batches, in any order. A pane whose protocol names its series
 *    (planHanging's `complete`) stays dark and takes no other series until that series is known, or until all of the
 *    study's series are (seriesKnown); only then does it fall back. Panes whose series is known hang at once. A study
 *    whose series aren't all known after WAIT_MS counts as complete: a series that comes within FALLBACK_MS of a
 *    fallback showing then takes its pane, as long as the reader has done nothing (no click, wheel or key in any window of
 *    the viewer since its load began, no other series or view).
 *    While the open study's series aren't all known, no prior counts as none: its panes wait, and the prior is chosen
 *    again as the series come.
 *
 * Global (classic script, after hanging-protocol.js, surface-manager.js and viewport-grid.js).
 */
(function (DV, $) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
// What a host's open() throws of a study that may not be shown.
const PRIOR_REFUSED = new Set(["DV_ACCESS_DENIED", "DV_STUDY_NOT_FOUND"]);

class HangingController {
  // In the viewer's language when they are read (a viewer mounted again may speak another).
  static get RESERVED_MESSAGE() { return t("Looking for prior..."); }
  static get PRIOR_TO_COME() { return t("The prior study has not arrived yet"); }
  static get PRIOR_EMPTY() { return t("The prior study has no images"); }
  static get LOOKUP_FAILED() { return t("The prior studies could not be looked up. Trying again."); }
  // What the panes for a prior say while it is only still to come: such a pane is black with its line, and says it only
  // after a while (DV.RevealGate).
  static get WAITS() { return new Set([HangingController.RESERVED_MESSAGE, HangingController.PRIOR_TO_COME]); }
  static PRIOR_RETRY_MS = 5000;
  static WAIT_MS = 15000; // how long a pane waits for a series its protocol names before the study counts as complete
  static FALLBACK_MS = 5000; // how long after it shows a fallback that the reader left alone gives way to the named series
  static READER_INPUTS = ["pointerdown", "wheel", "keydown"]; // what the reader does, in any window of the viewer
  static MODIFIERS = ["Alt", "Shift", "Control", "Meta"]; // pressed alone they do nothing
  static COMPARE_ID = "builtin:compare";
  static MPR_QUAD_ID = "builtin:mpr-quad";
  static MPR_3D_ID = "builtin:mpr-3d";

  // Two display rules ({orient, align, size}) alike; null and {} are both "none".
  static sameDisplayRule(a, b) {
    const key = (rule) => {
      if (!rule || typeof rule !== "object") return "";
      const list = (value) => (value == null ? null : [].concat(value).map(String));
      const out = { orient: list(rule.orient), align: list(rule.align), size: rule.size || null };
      return out.orient || out.align || out.size ? JSON.stringify(out) : "";
    };
    return key(a) === key(b);
  }

  // store: DVHangingProtocols.createStore(); getSurfaceManager() -> the page's SurfaceManager or null, which exists later
  // than this; setStatus(text): the status bar.
  // arriving(studyUid): whether more of the study is to come. seriesKnown(studyUid): whether every series of the study is
  // known, with what its header says (a study that is still arriving may have more); without it all of them always are.
  // states: { list() -> the open study's saved states, open(id), onSave() }, for the menu; null has none.
  constructor({ grid, studyStore, store, setStatus, getSurfaceManager, $menu, onSave, onManage, states = null, arriving = () => false, seriesKnown = () => true }) {
    this.arriving = arriving;
    this.seriesKnown = seriesKnown;
    this._waiting = new WeakSet(); // panes kept dark for a series their protocol names, which isn't known yet
    this._waitedOut = new Set(); // the studies whose series count as all known: they took longer than WAIT_MS
    this._waitTimers = new Map(); // study uid -> the timer that ends its wait
    this._fallbacks = new Map(); // pane -> what a protocol's fallback showed there, until the reader touches it
    this._priorToCome = null; // the loaded prior that has no series (yet)
    this._reservedMessage = HangingController.RESERVED_MESSAGE; // what the panes for a prior say meanwhile
    this._priorRetry = null; // the timer for the next try at a prior that could not be opened
    this.grid = grid;
    this.studyStore = studyStore;
    this.store = store;
    this.setStatus = setStatus || (() => {});
    this.getSurfaceManager = getSurfaceManager || (() => null);
    this.onSave = onSave || (() => {});
    this.onManage = onManage || (() => {});
    this.states = states;

    this.generation = 0;
    this.entry = null;
    this.summary = null;
    this.protocol = null; // what the panes were last hung by, for the menu's check mark
    // After release() of some of the screens, until anything is hung again: the protocol that the others were hung by and
    // what it still has to do there. { protocol, station: the screens it was fitted to, sections: the grid's surface -> its
    // section }. A window that comes later isn't among them.
    this.finishing = null;
    this._taken = new WeakMap(); // pane -> how often a host has laid out its screen (release())
    this.unlaid = false; // the opened study has nothing on the panes yet, by a protocol or by a host's layout (release())
    this.activeSeriesIndex = null; // Compare to prior's series, so a later plan keeps it
    this.station = null; // { sections: viewer sections (primary + secondaries), calibration: [mmPerPx or null per section] }
    this.relatedState = "searching"; // "searching" | "settled"
    this.priorRow = null; // the related-search row chosen, null when there is none (or it could not be used)
    this.priorStudy = null; // { studyUid, seriesList } once loaded
    this.priorEntry = null;
    this.priorRefused = ""; // why the prior of priorRow isn't shown, as the reader is told
    this._hostRefused = new Map(); // studyInstanceUID -> { row, why } of the priors that the host doesn't open
    grid.priorNote = (entry) => this.priorNote(entry);
    this.automatic = true; // whether nobody asked for this.protocol
    this._aim = "prior"; // what priorRow is: "prior", or the paired protocol whose other study it is
    this._priorTurn = 0; // another prior is asked for: what still comes for the last one is not
    this._linked = new WeakMap(); // pane -> the generation whose protocol set its link group
    this._touched = false; // the reader has done something since the study was opened
    this._priorLoading = false;
    this._linkFromProtocol = false;
    this.fit = null; // fitToStation's answer for this.protocol
    this.mainPlan = []; // per main cell
    this.secondaryPlans = []; // per secondary screen (n - 1): { layout, assignments: per cell }
    this._priorSections = new Set(); // the sections with a pane that waits for the prior, by the last plan

    this.hung = Promise.resolve(); // settles once the loads of the last hanging have, in every window; never rejects
    // SurfaceManager.start's `hanging`: screen(n) -> { layout, assignments } for secondary n (1-based), or null.
    this.surfaceInput = {
      screen: (n, surfaceId) => {
        const planned = this.secondaryPlans[(this.finishing ? this._finishingSection(surfaceId) : n) - 1];
        return planned ? { layout: planned.layout, assignments: planned.assignments } : null;
      },
      apply: (controller, assignment) => this._apply(controller, assignment, this.generation),
    };

    this.$menu = $menu || null;
    if (this.$menu) {
      this.$menu.on("click", "a", (event) => {
        event.preventDefault();
        const $item = $(event.currentTarget);
        this._onMenuItem($item.attr("data-action"), $item.attr("data-protocol-id"));
      });
      this._offStore = this.store.on(() => this.renderMenu());
      this.renderMenu();
    }
  }

  get closed() {
    return !!this._closed;
  }

  // The viewer closes: a host's protocol store outlives it.
  close() {
    this.generation++;
    this._closed = true;
    clearTimeout(this._priorRetry);
    for (const timer of (this._waitTimers || new Map()).values()) clearTimeout(timer);
    if (this._waitTimers) this._waitTimers.clear();
    this._forgetFallbacks();
    if (this._offTouch) this._offTouch();
    if (typeof this._offStore === "function") this._offStore();
    this._offStore = null;
  }

  _mainPanes() {
    return this.grid.surfaceControllers(DV.ViewportGrid.MAIN_SURFACE);
  }

  // ---- open ----

  // entry: the loaded current study; protocols: store.load()'s promise; related: the patient's studies where they are known
  // already (relatedSettled comes all the same).
  // -> { initial }: pane 0's load (the first pane with a series), for the viewer's `initialMainPromise`. Wrapped: an awaited
  // promise would make the caller wait for the images.
  async open({ entry, protocols, related = null }) {
    const generation = ++this.generation;
    this.unlaid = true;
    this.finishing = null;
    if (this.entry && entry && this.entry.studyInstanceUID !== entry.studyInstanceUID) {
      // Another study: what the last one still waited for, or might still re-hang, is over.
      for (const timer of (this._waitTimers || new Map()).values()) clearTimeout(timer);
      if (this._waitTimers) this._waitTimers.clear();
      this._forgetFallbacks();
    }
    this.entry = entry;
    this.summary = DV.studySummary(entry);
    if (related) this._related = related;
    if (this._aim && this._aim !== "prior") {
      this._aim = "prior";
      this._resetPrior();
    }
    this._readStation();
    if (entry.seriesList.length === 0) {
      this.fit = null;
      this.mainPlan = [];
      this.secondaryPlans = [];
      this.grid.setLayout("1x1");
      this.renderMenu();
      return { initial: Promise.resolve() };
    }
    const list = await protocols;
    if (generation !== this.generation) return { initial: Promise.resolve() };
    this.automatic = true;
    // The related studies may have come while the study had nothing to choose a prior by (its series were still to come):
    // the prior is chosen now, so that the plan reserves its pane and no series of this study goes there meanwhile.
    if (this.relatedState === "settled" && !this.priorRow && !this.priorStudy && !this.priorRefused) this._settlePrior();
    this._watchTouch();
    return { initial: this._hang(DV.selectProtocol(this.summary, list, this._related), generation) };
  }

  // Whether the reader does anything, in any window, while a protocol may still take the place of the first choice: one that
  // is in the list, or that another application puts there meanwhile.
  _watchTouch() {
    if (this._offTouch) this._offTouch();
    this._touched = false;
    if (typeof document === "undefined" || !document.addEventListener) return;
    const touched = (event) => {
      if (off !== this._offTouch || (event.type === "keydown" && HangingController.MODIFIERS.includes(event.key))) return;
      this._touched = true;
      off();
    };
    const late = setTimeout(() => {
      this._touched = true; // the reader is reading: nothing changes under their eyes
      off();
    }, HangingController.WAIT_MS);
    const docs = new Set();
    this._touchIn = (doc) => {
      if (!doc || docs.has(doc) || typeof doc.addEventListener !== "function") return;
      docs.add(doc);
      for (const type of HangingController.READER_INPUTS) doc.addEventListener(type, touched, true);
    };
    const off = () => {
      clearTimeout(late);
      for (const doc of docs) for (const type of HangingController.READER_INPUTS) doc.removeEventListener(type, touched, true);
      this._offTouch = this._touchIn = null;
    };
    this._offTouch = off;
    this._touchIn(document);
  }

  // What has come since the study was hung (the patient's other studies, series of its own) may make a protocol with
  // `studies` fit: it is hung in place of the first choice, if nobody has done anything yet. Else the reader is told that
  // it is there. -> whether it was hung.
  _hangBetter() {
    if (!this.automatic || !this.protocol || this._touched === undefined || !this._related) return false;
    const list = this.store && typeof this.store.list === "function" ? this.store.list() : [];
    if (!list.some((p) => p && Array.isArray(p.studies))) return false;
    const found = DV.selectProtocol(this.summary, list, this._related);
    if (!Array.isArray(found.studies) || found.id === this.protocol.id) return false;
    if (this._touched || (this.grid.controllers || []).some((c) => c && c.userAssigned)) {
      if (this._offered !== found.id) this.setStatus(t("The protocol {name} fits this patient's studies too: it is in the Protocol menu", { name: DV.protocolLabel(found) }));
      this._offered = found.id;
      return false;
    }
    const generation = ++this.generation;
    this._hang(found, generation).catch((error) => {
      console.warn("[hanging] series failed to load", error && error.message ? error.message : error);
    });
    return true;
  }

  // The screens as they are now: those that closed since the last hanging are not part of the next.
  _readStation() {
    const surfaces = this.getSurfaceManager();
    this.station = this._stationFrom(surfaces ? surfaces.sections() : null);
    this._calibrateMain();
  }

  // resolved: SurfaceManager.sections(), or null.
  _stationFrom(resolved) {
    if (!resolved || !resolved.primary) return null;
    const sections = [resolved.primary, ...(resolved.secondaries || [])];
    return { sections: sections.length, calibration: sections.map((section) => (section && Number(section.mmPerPx) > 0 ? Number(section.mmPerPx) : null)) };
  }

  // True size on this window: the primary section's calibration, none without a station.
  _calibrateMain() {
    if (typeof this.grid.setSurfaceCalibration === "function") {
      this.grid.setSurfaceCalibration(DV.ViewportGrid.MAIN_SURFACE, this.station ? this.station.calibration[0] : null);
    }
  }

  // What planHanging gets for the prior. _plan() starts its load, or the pane that waits for it (_apply).
  _priorForPlan(protocol) {
    if (!DV.protocolHangsPrior(protocol)) return null;
    // The entry's own list: a reload replaces it.
    if (this.priorStudy) return this.priorEntry ? { studyUid: this.priorStudy.studyUid, seriesList: this.priorEntry.seriesList } : this.priorStudy;
    // That there is no prior is known only once the open study's series are: until then, another may be chosen by them.
    return this.relatedState !== "settled" || this.priorRow || !this._isComplete(this.entry.studyInstanceUID) ? "pending" : null;
  }

  // Whether all of the study's series are known, or it is no use waiting for them any longer.
  _isComplete(studyUid) {
    if (!studyUid || !this._waitedOut || this._waitedOut.has(studyUid) || typeof this.seriesKnown !== "function") return true;
    try {
      return this.seriesKnown(studyUid) !== false;
    } catch (error) {
      console.warn("[hanging] whether a study's series are all known could not be told", error && error.message ? error.message : error);
      return true;
    }
  }

  // A pane waits for a series of `studyUid`: after WAIT_MS the study counts as complete, and the panes that wait for it
  // fall back.
  _waitAtMost(studyUid) {
    if (!this._waitTimers || this._waitTimers.has(studyUid) || this._waitedOut.has(studyUid)) return;
    this._waitTimers.set(studyUid, setTimeout(() => {
      this._waitTimers.delete(studyUid);
      if (this._closed) return;
      this._waitedOut.add(studyUid);
      console.warn("[hanging] the series that a protocol names did not all come in time: the panes waiting for them fall back");
      if (this.entry) this.seriesArrived(studyUid === this.entry.studyInstanceUID ? this.entry : this.priorEntry || this.entry);
    }, HangingController.WAIT_MS));
  }

  // Whether a screen is there that the protocol fills and that has a pane for the prior, by the last plan. Only then is
  // the host asked to open it. While the whole protocol is in force the answer is yes: a window that was closed may be
  // opened again, and shows it then.
  _isPriorNeeded() {
    if (!this.finishing) return true;
    return [...this.grid.surfaces.values()].some((surface) => this._priorSections.has(this.finishing.sections.get(surface)));
  }

  // The protocol that the panes are filled by: the one in force, or the one that still finishes some screens.
  get _filling() {
    return this.protocol || (this.finishing && this.finishing.protocol);
  }

  // The section that `finishing` has for the grid's surface `id`, -1 for a screen that it has nothing to do with.
  _finishingSection(id) {
    const section = this.finishing.sections.get(this.grid.surfaces.get(id));
    return section == null ? -1 : section;
  }

  _isFollowing(surfaceId) {
    return !this.finishing || this._finishingSection(surfaceId) >= 0;
  }

  // Fits the protocol to the sections and plans every cell of every section: mainPlan (section 0) and secondaryPlans.
  // An empty cell is { empty: true }. The fit never depends on the prior, so a re-plan once it is known keeps every layout.
  _plan() {
    const { protocol, station } = this.finishing || this;
    // One WebGL context per window allows every screen full; one per pane keeps the old 14.
    const sharedContexts = typeof DV.gpuPaneContextsShared === "function" ? DV.gpuPaneContextsShared() : true;
    const studyUid = this.entry.studyInstanceUID;
    const priorUid = this.priorStudy ? this.priorStudy.studyUid : null;
    const complete = { current: this._isComplete(studyUid), prior: this._isComplete(priorUid) };
    const { fit, sections } = DV.planSections({
      protocol,
      sectionCount: station ? station.sections : 1,
      maxPanes: DV.hpStationPaneLimit(sharedContexts),
      current: { studyUid, seriesList: this.entry.seriesList },
      prior: (fitted) => this._priorForPlan(fitted),
      activeSeriesIndex: this.activeSeriesIndex,
      currentOnMain: this.automatic,
      complete,
    });
    this.fit = fit;
    // A pane waits for a series: for how long at most.
    if (sections.some((cells) => cells.some((cell) => cell.waiting || cell.pending))) {
      if (!complete.current) this._waitAtMost(studyUid);
      if (priorUid && !complete.prior) this._waitAtMost(priorUid);
    }
    this._priorSections = new Set([...sections.keys()].filter((i) => sections[i].some((cell) => cell.pending)));
    // The other study of a paired protocol isn't there: its panes say what they are for.
    for (const cells of sections) cells.forEach((cell, i) => { if (cell.missing) cells[i] = { empty: true, refused: this._missingText() }; });
    // The panes of a prior that is refused say so; nothing is coming for them.
    if (this.priorRefused) {
      const refused = { empty: true, refused: this._withRefusals(this.priorRefused) };
      for (const cells of sections) cells.forEach((cell, i) => { if (cell.pending) cells[i] = refused; });
    }
    if (station && typeof DV.fillEmptySections === "function") {
      const filled = DV.fillEmptySections(sections, { studyUid: this.entry.studyInstanceUID, seriesList: this.entry.seriesList });
      filled.forEach((cells, i) => (sections[i] = cells));
    }
    this.mainPlan = this._isFollowing(DV.ViewportGrid.MAIN_SURFACE) ? this._currentFirst(sections[0] || []) : [];
    this.secondaryPlans = station ? fit.sections.slice(1).map((section, i) => ({ layout: section.layout, assignments: sections[i + 1] })) : [];
    // Only a protocol that hangs a prior, as fitted, has its study loaded.
    if (DV.protocolHangsPrior(fit.protocol)) this._startPrior();
  }

  // Asks for the prior, once, when it is known which one it is.
  _startPrior() {
    if (this.relatedState === "settled" && !this.priorStudy && !this.priorRefused) this._loadPrior();
  }

  // The main grid's layout by the fit; one the grid does not know (a protocol saved by a newer page) is 1x1.
  _mainLayout() {
    // A phone shows one pane at first, whatever the protocol says (docs/viewer.md "On a phone"); the protocol's other
    // series are in the series list. Until the reader (or the host) lays the panes out as more than one.
    if (this.onePane && (!this.readerLaidOut || this.grid.layout === "1x1")) return "1x1";
    const layout = this.fit && this.fit.sections[0] ? this.fit.sections[0].layout : "1x1";
    return DV.ViewportGrid.PANE_COUNT_BY_LAYOUT[layout] ? layout : "1x1";
  }

  _phoneOne() {
    return !this.readerLaidOut && !this.station && typeof DV.isPhone === "function" && DV.isPhone();
  }

  // Hung as one pane, that is the open study's: a protocol may name the prior's first (Mammography: the prior row above).
  _currentFirst(cells) {
    if (!this.onePane) return cells;
    const studyUid = this.entry.studyInstanceUID;
    const at = cells.findIndex((cell) => cell && !cell.empty && (cell.studyUid === studyUid || (cell.waiting && cell.study === "current")));
    return at > 0 ? [cells[at], ...cells.filter((_, i) => i !== at)] : cells;
  }

  // The reader chose a layout (the toolbar's Layout menu): a phone shows as many panes as that from now on.
  layoutChosen() {
    this.readerLaidOut = true;
  }

  // A study's series list was rebuilt (StudyStore.reloadStudyMetadata): every positional holder follows its series by the
  // store's seriesRemap (old index -> new, -1 gone). A cell whose series is gone becomes empty, an overlay's is dropped.
  remapStudySeries(studyUid, seriesRemap) {
    if (!Array.isArray(seriesRemap)) return;
    const to = (index) => (Number.isInteger(index) && index >= 0 && index < seriesRemap.length ? seriesRemap[index] : -1);
    const remapCell = (cell) => {
      if (!cell || cell.studyUid !== studyUid) return cell;
      const out = { ...cell };
      if (Number.isInteger(out.seriesIndex)) {
        out.seriesIndex = to(out.seriesIndex);
        if (out.seriesIndex < 0) return { empty: true };
      }
      if (out.fuse && Number.isInteger(out.fuse.seriesIndex)) {
        const fuse = to(out.fuse.seriesIndex);
        if (fuse < 0) delete out.fuse;
        else out.fuse = { ...out.fuse, seriesIndex: fuse };
      }
      return out;
    };
    if (this.entry && this.entry.studyInstanceUID === studyUid && Number.isInteger(this.activeSeriesIndex)) {
      const moved = to(this.activeSeriesIndex);
      this.activeSeriesIndex = moved >= 0 ? moved : null;
    }
    this.mainPlan = this.mainPlan.map(remapCell);
    this.secondaryPlans = this.secondaryPlans.map((planned) => ({ ...planned, assignments: (planned.assignments || []).map(remapCell) }));
    // The prior's list is the store entry's own array, replaced by a reload.
    if (this.priorStudy && this.priorEntry && this.priorEntry.studyInstanceUID === studyUid) this.priorStudy = { ...this.priorStudy, seriesList: this.priorEntry.seriesList };
  }

  // The newest plan's assignment for a pane on any window, or null.
  assignmentOf(controller) {
    const surfaceId = controller.surfaceId || DV.ViewportGrid.MAIN_SURFACE;
    const index = this.grid.surfaceControllers(surfaceId).indexOf(controller);
    if (surfaceId === DV.ViewportGrid.MAIN_SURFACE) return this.mainPlan[index] || null;
    const surfaces = this.getSurfaceManager();
    const section = this.finishing ? this._finishingSection(surfaceId) : surfaces ? surfaces.sectionOf(surfaceId) : 0;
    const planned = this.secondaryPlans[section - 1];
    return (planned && planned.assignments[index]) || null;
  }

  _missingText() {
    const { modalities = [], bodyParts = [], descriptions = [] } = (this.protocol || this.finishing.protocol).studies[1];
    return t("No study of this patient for this pane: {rules}", { rules: [modalities.join(" + "), ...bodyParts, ...descriptions].filter(Boolean).join(", ") });
  }

  // Which study "the prior" is depends on the protocol, for a paired one on its rule for the other study (which the host may
  // have changed since it was hung): another one than the last asked for is looked for anew.
  _aimPrior() {
    const aim = DV.isPaired && DV.isPaired(this.protocol) ? JSON.stringify(this.protocol.studies[1]) : "prior";
    if (aim === (this._aim || "prior")) return;
    this._aim = aim;
    this._resetPrior();
    if (this.relatedState === "settled") this._settlePrior();
  }

  _resetPrior() {
    this._priorTurn = (this._priorTurn || 0) + 1;
    clearTimeout(this._priorRetry);
    this.priorRow = this.priorStudy = this.priorEntry = this._priorToCome = null;
    this.priorRefused = "";
    this._priorLoading = false;
    this._reservedMessage = HangingController.RESERVED_MESSAGE;
  }

  // Lays out and fills every pane by `protocol`. -> the first load (rejects when that load does).
  _hang(given, generation) {
    const bound = DV.bindProtocol ? DV.bindProtocol(given, this.summary, this._related) : null;
    const protocol = bound ? bound.protocol : given;
    this.protocol = protocol;
    this._aimPrior();
    this.finishing = null;
    this.unlaid = false;
    // The crosshair point and the panes' link groups belong to the panes as they were hung: a new
    // hanging starts with every pane in one group.
    this.grid.paneLink.resetPaneLinks();
    this._readStation();
    // Kept until the next hanging: what comes later is for the panes as they are, also when a phone was turned or widened since.
    this.onePane = this._phoneOne();
    this._plan();
    const layout = this._mainLayout();
    // A station's grid is laid out again only when it changes; any other grid every time, as before .
    if (!this.station || this.grid.layout !== layout) this.grid.setLayout(layout, { autoFill: false });
    let initial = null;
    const loads = [];
    this._mainPanes().forEach((controller, i) => {
      const load = this._apply(controller, this.mainPlan[i] || { empty: true }, generation);
      loads.push(load);
      if (!initial && this.mainPlan[i] && this.mainPlan[i].studyUid) initial = load;
      else load.catch((error) => console.warn("[hanging] series failed to load in pane", i, error && error.message ? error.message : error));
    });
    this._syncLink(protocol);
    const surfaces = this.getSurfaceManager();
    if (surfaces) loads.push(surfaces.hangingChanged());
    this.hung = Promise.allSettled(loads);
    this.renderMenu();
    return initial || Promise.resolve();
  }

  // Through the toolbar's button, so its state and the crosshair rules stay right. Off again only if a protocol turned
  // it on; a reader's own Link stays.
  _syncLink(protocol) {
    const enabled = this.grid.paneLink.enabled;
    if (protocol.link && !enabled) {
      $("#btn-tool-link").trigger("click");
      this._linkFromProtocol = true;
    } else if (!protocol.link && enabled && this._linkFromProtocol) {
      $("#btn-tool-link").trigger("click");
      this._linkFromProtocol = false;
    } else if (!protocol.link) {
      this._linkFromProtocol = false;
    }
  }

  // One assignment on one pane. Never rejects for a stale step; rejects when its load fails. Its display rule goes with
  // the load; a pane already showing the series takes the rule at once when it differs (a re-hang applies or clears it).
  async _apply(controller, assignment, generation) {
    if (generation !== this.generation || !controller || controller.destroyed) return;
    if (this._touchIn && controller.$root && controller.$root[0]) this._touchIn(controller.$root[0].ownerDocument);
    const taken = this._taken.get(controller);
    const isStale = () => generation !== this.generation || taken !== this._taken.get(controller);
    // Once per hanging: from then on the reader's choice of a group counts.
    if (assignment.linked && this._linked.get(controller) !== generation) DV.hangingLook.applyLinked(this.grid.paneLink, controller, assignment.linked);
    if (assignment.linked) this._linked.set(controller, generation);
    if (assignment.waiting) {
      // Its series is still to come: nothing else meanwhile, and nothing that it said of a prior is taken back.
      this._forgetFallback(controller);
      if (this._waiting) this._waiting.add(controller);
      controller.waitsForSeries = true; // session.layout tells it as "waiting" (layout-state.js)
      if (!controller.isReserved) {
        controller.showReserved("");
        this._relabel();
      }
      return;
    }
    if (this._waiting) this._waiting.delete(controller);
    controller.waitsForSeries = false;
    if (!assignment.pending) this._forgetFallback(controller);
    if (assignment.pending) {
      if (!controller.isReserved) {
        controller.showReserved(this._reservedMessage, { waits: HangingController.WAITS.has(this._reservedMessage) });
        this._relabel();
      }
      // The plan may be one that no pane waited by when it was made (_isPriorNeeded).
      this._startPrior();
      return;
    }
    if (assignment.refused) {
      controller.showInstead(assignment.refused);
      return;
    }
    if (assignment.empty) {
      // showReserved empties a pane whatever it holds, clearReserved leaves it in its default empty state.
      if (controller.studyEntry || controller.isReserved) {
        controller.showReserved("");
        controller.clearReserved();
      }
      return;
    }
    const entry = controller.studyEntry;
    const showing = !!entry && entry.studyInstanceUID === assignment.studyUid && controller.seriesIndex === assignment.seriesIndex;
    const display = assignment.display || null;
    if (showing && typeof controller.applyDisplayRule === "function" && !HangingController.sameDisplayRule(controller.displayRule, display)) {
      controller.applyDisplayRule(display);
    }
    // A fallback is watched from before its load: what the reader does meanwhile counts.
    const kept = assignment.fallback && !controller.userAssigned ? this._watchFallback(controller) : null;
    if (!showing) {
      try {
        await this.grid.activateSeriesInPane(this.grid.controllers.indexOf(controller), assignment.studyUid, assignment.seriesIndex, undefined, {
          source: "protocol",
          prefetch: assignment.study === "prior" ? "series" : undefined,
          isStale,
          display,
        });
      } catch (error) {
        // Refused or failed before it started: nothing is coming for this pane.
        if (controller.isReserved && !controller.destroyed) controller.clearReserved();
        if (kept && this._fallbacks.get(controller) === kept) this._forgetFallback(controller);
        throw error;
      }
      if (isStale() || controller.destroyed) {
        if (kept && this._fallbacks.get(controller) === kept) this._forgetFallback(controller);
        return;
      }
    }
    if (kept && !controller.userAssigned) this._fallbackShown(controller, kept);
    else if (kept) this._forgetFallback(controller);
    if (assignment.view === "3d") {
      // A 3D pane: the volume loads (a downsampled first frame when cold, mpr-controller.js), then the protocol's
      // preset and side. Without the GPU tier the pane keeps the stack in 2D.
      if (!controller.isVolumeRenderingAvailable() || controller.userAssigned) return;
      const mpr = controller.mprController;
      if (!mpr.isVolumeRendering()) await controller.toggleVolumeRendering();
      if (controller.destroyed) return;
      if (isStale()) {
        // As below for MPR: a newer plan may not want this pane in 3D any more.
        const latest = this.assignmentOf(controller);
        if (!controller.userAssigned && mpr.active && !(latest && latest.view === "3d")) controller.exitMpr();
        return;
      }
      if (mpr.isVolumeRendering() && (assignment.preset || assignment.camera)) {
        mpr.applyVolumeState({ preset: assignment.preset, camera: assignment.camera });
        controller.paintToolbar();
      }
    } else if (assignment.view) {
      if (!controller.isMprAvailable() || controller.userAssigned) return;
      if (controller.mprController.isVolumeRendering()) controller.exitMpr();
      await controller.activateMpr(assignment.view);
      if (controller.destroyed) return;
      // Building the volume takes a while: a newer plan may not want this pane in MPR any more, and that plan's own fill
      // could not tell, because MPR was not on yet when it ran. A pane that was filled by somebody else is theirs.
      if (isStale()) {
        const latest = this.assignmentOf(controller);
        if (!controller.userAssigned && controller.mprController.active && !(latest && latest.view)) controller.exitMpr();
      }
    } else if (showing && controller.mprController.active) {
      controller.exitMpr();
    }
    const isOurs = () => !isStale() && !controller.destroyed && !controller.userAssigned && !!controller.studyEntry
      && controller.studyEntry.studyInstanceUID === assignment.studyUid && controller.seriesIndex === assignment.seriesIndex;
    if (assignment.look && isOurs()) DV.hangingLook.applyLook(controller, assignment.look);
    // `fuse`: the protocol's overlay on this pane's series, once it shows (never over a reader's own choice).
    if (assignment.fuse && typeof DV.PaneFusion !== "undefined" && !isStale() && !controller.destroyed
      && !controller.userAssigned && controller.studyEntry && controller.studyEntry.studyInstanceUID === assignment.studyUid) {
      const overlay = controller.studyEntry.seriesList[assignment.fuse.seriesIndex];
      const fusion = DV.PaneFusion.for(controller);
      const look = overlay && assignment.fuse.look ? DV.hangingLook.overlayLook(fusion, controller.studyEntry, overlay, assignment.fuse.look) : undefined;
      if (overlay && !(fusion.overlay && fusion.overlay.seriesInfo === overlay)) await fusion.startOverlay(controller.studyEntry, overlay, look);
      else if (overlay && look) DV.hangingLook.relookOverlay(fusion, look);
    }
  }

  // A pane that is kept for what is still to come has no line of a series (study-arrival.js paneText): what it had goes,
  // once for all the panes of one step.
  _relabel() {
    if (this._relabelling) return;
    this._relabelling = true;
    queueMicrotask(() => {
      this._relabelling = false;
      const arrival = DV.studyArrival;
      if (arrival && !this._closed) arrival.panesChanged();
    });
  }

  // ---- fallbacks ----

  // Whether a newer plan's `assignment` goes in a pane that the protocol filled before: one that it keeps for a series still
  // to come (but for a prior that is still pending), or a fallback that the reader left as it was, which gives way to the
  // series the protocol names.
  _takesNew(controller, assignment) {
    if (controller.userAssigned || controller.destroyed) return false;
    if (controller.isReserved) return !assignment.pending;
    if (!controller.studyEntry || !assignment.studyUid || !Number.isInteger(assignment.seriesIndex) || assignment.fallback) return false;
    const same = controller.studyEntry.studyInstanceUID === assignment.studyUid && controller.seriesIndex === assignment.seriesIndex;
    return !same && this._isUntouchedFallback(controller);
  }

  // The protocol hangs a fallback in the pane (its series wasn't there). For a short while after it shows (FALLBACK_MS), and
  // only until the reader does anything at all in any window of the viewer (a click, the wheel, a key, a tool of a
  // toolbar), a series that matches may take its place. Watched from before its load: what the reader does while it loads
  // counts too. -> the record, which _apply completes once the fallback shows.
  _watchFallback(controller) {
    if (!this._fallbacks) return null;
    this._forgetFallback(controller);
    const kept = { series: null, attempt: null, shownAt: 0, timer: null };
    this._fallbacks.set(controller, kept);
    this._listenForReader();
    return kept;
  }

  // The fallback in the pane has shown: the time it may still give way runs from now.
  _fallbackShown(controller, kept) {
    if (!kept || !this._fallbacks || this._fallbacks.get(controller) !== kept) return;
    kept.series = controller.selectedSeries;
    kept.attempt = controller._readerAttempt;
    kept.shownAt = Date.now();
    kept.timer = setTimeout(() => this._forgetFallback(controller), HangingController.FALLBACK_MS);
  }

  // One listener per window of the viewer while any fallback may give way: whatever the reader does, wherever, ends that
  // for all of them. A window that opens later is listened to from the next fallback on.
  _listenForReader() {
    const docs = new Set();
    if (typeof document !== "undefined" && document) docs.add(document);
    for (const controller of this.grid.controllers || []) {
      const root = controller && controller.$root && controller.$root[0];
      if (root && root.ownerDocument) docs.add(root.ownerDocument);
    }
    if (!this._readerDocs) this._readerDocs = new Map();
    if (!this._onReader) {
      this._onReader = (event) => {
        if (event.type === "keydown" && HangingController.MODIFIERS.includes(event.key)) return;
        this._forgetFallbacks();
      };
    }
    for (const doc of docs) {
      if (this._readerDocs.has(doc) || typeof doc.addEventListener !== "function") continue;
      for (const type of HangingController.READER_INPUTS) doc.addEventListener(type, this._onReader, true);
      this._readerDocs.set(doc, () => {
        for (const type of HangingController.READER_INPUTS) doc.removeEventListener(type, this._onReader, true);
      });
    }
  }

  _forgetFallbacks() {
    for (const pane of [...(this._fallbacks || new Map()).keys()]) this._forgetFallback(pane);
  }

  _forgetFallback(controller) {
    const kept = this._fallbacks && this._fallbacks.get(controller);
    if (!kept) return;
    this._fallbacks.delete(controller);
    clearTimeout(kept.timer);
    if (this._fallbacks.size === 0 && this._readerDocs) {
      for (const off of this._readerDocs.values()) off();
      this._readerDocs.clear();
    }
  }

  // Whether the pane still shows the fallback that the protocol hung there, as it was hung, and may still give way.
  _isUntouchedFallback(controller) {
    const kept = this._fallbacks && this._fallbacks.get(controller);
    if (!kept || !kept.shownAt) return false;
    const mpr = controller.mprController;
    const same = !controller.destroyed && !controller.userAssigned && controller.selectedSeries === kept.series
      && controller._readerAttempt === kept.attempt && !(mpr && mpr.active)
      && Date.now() - kept.shownAt <= HangingController.FALLBACK_MS;
    if (!same) this._forgetFallback(controller);
    return same;
  }

  // ---- the prior ----

  // The panes that wait for a prior say why, in every window, and not those that wait for what a host has laid out there.
  // "No prior" is said only when that is known.
  _sayReserved(message) {
    this._reservedMessage = this._withRefusals(message);
    this._showReserved();
  }

  _showReserved() {
    DV.eachPane(this.grid.controllers, "why a pane waits", (controller) => controller.isReserved && !controller.userAssigned && !(this._waiting && this._waiting.has(controller)) && controller.showReserved(this._reservedMessage, { waits: HangingController.WAITS.has(this._reservedMessage) }));
  }

  // The prior to hang: one that the host refused only when there is no other.
  _choosePrior() {
    const related = this._related || [];
    const choose = this._aim && this._aim !== "prior" && this.protocol
      ? (rows) => DV.companionOf(this.protocol, this.summary, rows) : (rows) => DV.selectPrior(this.summary, rows);
    return choose(related.filter((row) => !this._hostRefused.has(row.studyInstanceUID))) || choose(related);
  }

  // A line for each prior that the host refused, the newest first. -> [] while there is none.
  _refusals() {
    return [...this._hostRefused.values()]
      .sort((a, b) => String(b.row.studyDate).localeCompare(String(a.row.studyDate)))
      .map(({ row, why }) => t("The prior study of {date} can't be shown: {reason}", { date: DVDateFormat.format(row.studyDate), reason: why }));
  }

  // `message`, with what the host refused before the prior that it is about.
  _withRefusals(message) {
    return [message, ...this._refusals()].join("\n");
  }

  // What a pane with the study `entry` says beside its date when a better prior was refused: { text, title }, or null.
  priorNote(entry) {
    if (!this._hostRefused.size || !this.priorStudy || entry.studyInstanceUID !== this.priorStudy.studyUid) return null;
    const newer = [...this._hostRefused.values()].some(({ row }) => String(row.studyDate) > String(this.priorRow.studyDate));
    return { text: newer ? t("(a newer one can't be shown)") : t("(another one can't be shown)"), title: this._refusals().join("\n") };
  }

  // The related studies could not be looked up, and are looked up again (relatedSettled).
  relatedFailed() {
    if (this._closed || this.relatedState === "settled") return;
    this._sayReserved(HangingController.LOOKUP_FAILED);
  }

  // related: the search's rows (only this study when it failed or found nothing). Never rejects.
  relatedSettled(related) {
    this.relatedState = "settled";
    this._related = related;
    this._reservedMessage = HangingController.RESERVED_MESSAGE;
    if (!this.entry || this._closed) return;
    this._settlePrior();
    if (this._hangBetter()) return;
    this._fillReserved();
  }

  // The prior by what is known of the open study and its related ones, and what its panes say meanwhile.
  _settlePrior() {
    this.priorRow = this._choosePrior();
    if (this.priorRow && this._hostRefused.has(this.priorRow.studyInstanceUID)) this._reservedMessage = this._refusals().join("\n");
  }

  // The study was hung again (it had nothing to show before): what is known of the related ones counts for that too.
  relatedKnown() {
    if (this._related) this.relatedSettled(this._related);
  }

  async _loadPrior(wait = HangingController.PRIOR_RETRY_MS) {
    if (this._priorLoading || !this.priorRow || !this._isPriorNeeded()) return;
    this._priorLoading = true;
    const turn = this._priorTurn;
    const isOver = () => this._closed || turn !== this._priorTurn;
    // Of a source that looks for the related studies: what it named is there, and a failure isn't the last word.
    const named = !!this.grid.source && typeof this.grid.source.related === "function";
    let prior = null;
    try {
      const entry = await this.studyStore.getOrLoadStudy(this.priorRow.studyInstanceUID);
      if (isOver()) return;
      this.priorRefused = DV.studyRefusal(this.grid.source, this.entry, entry);
      if (!this.priorRefused && entry.seriesList.length === 0 && (named || this.arriving(entry.studyInstanceUID))) {
        this._priorToCome = entry; // _priorLoading stays set: it still is
        this._sayReserved(this.arriving(entry.studyInstanceUID) ? HangingController.PRIOR_TO_COME : HangingController.PRIOR_EMPTY);
        return;
      }
      if (!this.priorRefused && entry.seriesList.length > 0) {
        this.priorEntry = entry;
        prior = { studyUid: entry.studyInstanceUID, seriesList: entry.seriesList };
      }
    } catch (error) {
      console.warn("[hanging] prior study failed to load", error && error.message ? error.message : error);
      if (isOver()) return;
      if (named && !this._closed && PRIOR_REFUSED.has(error && error.code)) {
        // The host's last word: it isn't asked for again, and the next one is hung in its place.
        this._hostRefused.set(this.priorRow.studyInstanceUID, { row: this.priorRow, why: error.message || t("it may not be opened") });
        const next = this._choosePrior();
        if (next && !this._hostRefused.has(next.studyInstanceUID)) {
          this.priorRow = next;
          this._sayReserved(HangingController.RESERVED_MESSAGE);
          this._priorLoading = false;
          this._loadPrior();
          return;
        }
        this.priorRow = next || this.priorRow; // none: the open study was corrected meanwhile, and is older than they are
        this._reservedMessage = this._refusals().join("\n");
        this._showReserved();
        return; // _priorLoading stays set: there is none to ask for
      }
      if (named && !this._closed) {
        this._sayReserved(t("The prior study could not be opened: {reason}. Trying again.", { reason: (error && error.message) || t("it failed") }));
        this._priorRetry = setTimeout(() => {
          this._priorLoading = false;
          this._loadPrior(Math.min(wait * 2, 60000));
        }, wait);
        return;
      }
    }
    if (isOver()) return;
    this._priorKnown(prior);
  }

  _priorKnown(prior) {
    this._priorLoading = false;
    this.priorStudy = prior;
    if (!prior && !this.priorRefused) this.priorRow = null;
    this._fillReserved();
  }

  // The metadata of a study that is loaded was read again: the prior may be provably the same patient's now, or not any
  // more. The panes that are for it follow, but for those that the reader filled.
  metadataChanged(studyUid) {
    if (this._closed || !this.entry || !this.priorRow || this._priorLoading) return;
    const priorUid = this.priorRow.studyInstanceUID;
    if (studyUid !== this.entry.studyInstanceUID && studyUid !== priorUid) return;
    const prior = this.studyStore.getEntry(priorUid);
    if (!prior || !prior.loaded) return; // asked when it is
    const refused = DV.studyRefusal(this.grid.source, this.entry, prior);
    if (refused === this.priorRefused) return;
    this.priorRefused = refused;
    const usable = !refused && prior.seriesList.length > 0;
    this.priorEntry = usable ? prior : null;
    this.priorStudy = usable ? { studyUid: priorUid, seriesList: prior.seriesList } : null;
    if (!this._filling) return;
    this._plan();
    const only = (assignment) => assignment.study === "prior" || !!assignment.refused;
    this._mainPanes().forEach((controller, i) => {
      if (controller.userAssigned || !this.mainPlan[i] || !only(this.mainPlan[i])) return;
      this._apply(controller, this.mainPlan[i], this.generation).catch((error) => {
        console.warn("[hanging] series failed to load in pane", i, error && error.message ? error.message : error);
      });
    });
    const surfaces = this.getSurfaceManager();
    if (surfaces) surfaces.hangingChanged({ only });
    this._sayNoPrior();
  }

  // Compare to prior, without one that can be compared.
  _sayNoPrior() {
    if (!this._filling || this._filling.id !== HangingController.COMPARE_ID || this.relatedState !== "settled") return;
    if (this.priorRefused) this.setStatus(this.priorRefused);
    else if (!this.priorRow) this.setStatus(t("No prior study to compare"));
  }

  // Plans again with what is known of the prior: only a pane still reserved, and not the reader's, takes the answer.
  _fillReserved() {
    if (!this._filling) return;
    const generation = this.generation;
    this._plan();
    const only = (assignment, controller) => (controller.isReserved && !controller.userAssigned) || this._takesNew(controller, assignment);
    this._mainPanes().forEach((controller, i) => {
      if (!this.mainPlan[i] || !only(this.mainPlan[i], controller)) return;
      this._apply(controller, this.mainPlan[i], generation).catch((error) => {
        console.warn("[hanging] series failed to load in pane", i, error && error.message ? error.message : error);
      });
    });
    const surfaces = this.getSurfaceManager();
    if (surfaces) surfaces.hangingChanged({ only });
    this._sayNoPrior();
  }

  // A study changed (study-arrival.js): panes the protocol left empty get what it now has for them. A pane that shows
  // something, or that the reader chose or emptied, stays; so does the layout.
  seriesArrived(entry) {
    if (!this._filling || this._closed) return;
    if (entry === this._priorToCome) {
      if (entry.seriesList.length === 0) {
        this._sayReserved(this.arriving(entry.studyInstanceUID) ? HangingController.PRIOR_TO_COME : HangingController.PRIOR_EMPTY);
        return;
      }
      this._priorToCome = null;
      this.priorEntry = entry;
      this._priorKnown(entry.seriesList.length ? { studyUid: entry.studyInstanceUID, seriesList: entry.seriesList } : null);
      return;
    }
    if (entry !== this.entry && entry !== this.priorEntry) return;
    this.summary = DV.studySummary(this.entry);
    // No prior was found by what was known of the open study: what has come since may find one.
    if (entry === this.entry && this.relatedState === "settled" && this._related && !this.priorRow && !this.priorStudy && !this.priorRefused && !this._priorLoading) this._settlePrior();
    if (entry === this.entry && this._hangBetter()) return;
    this._plan();
    const shown = (assignment) => this.grid.controllers.some((c) => c.studyEntry && c.studyEntry.studyInstanceUID === assignment.studyUid && c.seriesIndex === assignment.seriesIndex);
    const only = (assignment, controller) => {
      if (controller.isReserved || controller.studyEntry) return this._takesNew(controller, assignment);
      return !controller.userAssigned && !!assignment.studyUid && (!shown(assignment) || !!assignment.view);
    };
    if (this.grid.layout === this._mainLayout()) {
      this._mainPanes().forEach((controller, i) => {
        if (!this.mainPlan[i] || !only(this.mainPlan[i], controller)) return;
        this._apply(controller, this.mainPlan[i], this.generation).catch((error) => {
          console.warn("[hanging] series failed to load in pane", i, error && error.message ? error.message : error);
        });
      });
    }
    const surfaces = this.getSurfaceManager();
    if (surfaces) surfaces.hangingChanged({ only, keepLayout: true });
  }

  // ---- reader actions ----

  // The Protocol menu asked for this: it replaces whatever the panes show, the reader's own choices included.
  // automatic: nobody chose this protocol, only that the viewer picks one.
  pick(protocol, { activeSeriesIndex = null, automatic = false } = {}) {
    if (!this.entry || this.entry.seriesList.length === 0) return;
    const generation = ++this.generation;
    if (!automatic) this.readerLaidOut = true;
    this.automatic = automatic;
    this.activeSeriesIndex = activeSeriesIndex;
    this.grid.controllers.forEach((controller) => { controller.userAssigned = false; });
    this._hang(protocol, generation).catch((error) => {
      console.warn("[hanging] series failed to load", error && error.message ? error.message : error);
    });
  }

  compareToPrior() {
    const prior = this._aim && this._aim !== "prior" ? DV.selectPrior(this.summary, this._related) : this.priorRow;
    if (this.relatedState === "settled" && !prior) {
      this.setStatus(t("No prior study to compare"));
      return;
    }
    const active = this.grid.activeController;
    const showsCurrent = !!active && active.studyEntry === this.entry && active.seriesIndex >= 0;
    this.pick(DV.BUILTIN_PROTOCOLS.find((p) => p.id === HangingController.COMPARE_ID), { activeSeriesIndex: showsCurrent ? active.seriesIndex : null });
    this._sayNoPrior();
  }

  mprQuad() {
    const eligible = !!this.entry && this.entry.seriesList.some((series) => series.parallelStack && DV.classifySeries(series).diagnostic && DV.MprController.isSeriesEligible(series));
    if (!eligible) {
      this.setStatus(t("No series in this study can be shown in MPR"));
      return;
    }
    this.pick(DV.BUILTIN_PROTOCOLS.find((p) => p.id === HangingController.MPR_QUAD_ID));
  }

  // MPR + 3D: MPR quad with a 3D pane in place of the source stack; needs the GPU tier.
  mpr3d() {
    const eligible = !!this.entry && this.entry.seriesList.some((series) => series.parallelStack && DV.classifySeries(series).diagnostic && DV.MprController.isSeriesEligible(series));
    if (!eligible) {
      this.setStatus(t("No series in this study can be shown in MPR"));
      return;
    }
    if (!DV.MprController.isVolumeRenderingAvailable()) {
      this.setStatus(t("3D needs GPU rendering (WebGL2), which this browser or device does not offer"));
      return;
    }
    this.pick(DV.BUILTIN_PROTOCOLS.find((p) => p.id === HangingController.MPR_3D_ID));
  }

  resetToDefault() {
    if (this.summary) this.pick(DV.selectProtocol(this.summary, this.store.list(), this._related), { automatic: true });
  }

  // Whoever lays the panes out themselves (session.layout.set): no protocol is in force, and nothing that is still on its
  // way for one is shown. surfaceIds: only on those of the grid's surfaces. On the others what the protocol has begun is
  // finished, as a prior that is yet to come or a plane that is being made, until something is hung again.
  release(surfaceIds = null) {
    const rest = surfaceIds && this._filling ? this._sectionsBut(surfaceIds) : null;
    if (rest && rest.size) {
      this.finishing = { protocol: this._filling, station: this.finishing ? this.finishing.station : this.station, sections: rest };
      this.protocol = null;
      for (const id of surfaceIds) {
        if (id === DV.ViewportGrid.MAIN_SURFACE) this.mainPlan = [];
        for (const controller of this.grid.surfaceControllers(id)) {
          this._taken.set(controller, (this._taken.get(controller) || 0) + 1);
          controller.waitsForSeries = false;
        }
      }
      this.renderMenu();
      return;
    }
    this.generation++;
    this.finishing = null;
    this.unlaid = false;
    this.protocol = null;
    this._forgetFallbacks();
    for (const controller of this.grid.controllers || []) if (controller) controller.waitsForSeries = false;
    this.mainPlan = [];
    this.secondaryPlans = [];
    this.renderMenu();
  }

  // The surfaces that the protocol has hung, but for `surfaceIds`: the grid's surface -> its section.
  _sectionsBut(surfaceIds) {
    const surfaces = this.getSurfaceManager();
    const out = new Map();
    for (const [id, surface] of this.grid.surfaces) {
      const section = this.finishing ? this._finishingSection(id) : id === DV.ViewportGrid.MAIN_SURFACE ? 0 : (surfaces && surfaces.sectionOf(id)) || -1;
      if (section >= 0 && !surfaceIds.includes(id)) out.set(surface, section);
    }
    return out;
  }

  // The screens are others than the study was hung on (resolved: SurfaceManager.sections()): the protocol is fitted
  // again over them, so the main grid may change layout. What the reader chose stays: the series, and MPR or 3D in a
  // pane the plan so far gave no view. Claimed here, as protocols activate MPR through the same calls.
  stationResolved(resolved) {
    if (this._closed) return;
    this.station = this._stationFrom(resolved);
    this._calibrateMain();
    if (!this.station || !this.entry || !this.protocol) {
      this.keepCurrent();
      return;
    }
    const generation = ++this.generation;
    (this.mainPlan || []).forEach((before, i) => {
      const controller = this._mainPanes()[i];
      const mpr = controller && controller.mprController;
      if (mpr && mpr.active && !(before && before.view)) controller.claimForReader();
    });
    this._plan();
    const layout = this._layoutWithReaders();
    if (this.grid.layout !== layout) this.grid.setLayout(layout, { autoFill: false });
    this._mainPanes().forEach((controller, i) => {
      if (controller.userAssigned || !this.mainPlan[i]) return;
      this._apply(controller, this.mainPlan[i], generation).catch((error) => {
        console.warn("[hanging] series failed to load in pane", i, error && error.message ? error.message : error);
      });
    });
    this.keepCurrent();
    const surfaces = this.getSurfaceManager();
    if (surfaces) surfaces.hangingChanged();
    this.renderMenu();
  }

  // The open study is on a pane of the main window, at least one, after its panes became other ones without anybody
  // choosing their contents: the screens changed, a window closed, another layout was chosen. An empty pane takes it,
  // else the last one that the reader did not fill, else one pane more than the layout has (with sixteen: the last).
  keepCurrent() {
    const { grid, entry } = this;
    if (this._closed || !entry || !entry.seriesList.length) return;
    let panes = this._mainPanes();
    if (!panes.length || panes.some((c) => c.studyEntry === entry)) return;
    // A pane that waits for a series the protocol names: that is where the open study comes.
    if (panes.some((c, i) => this.mainPlan[i] && this.mainPlan[i].waiting && this.mainPlan[i].study === "current" && c.isReserved && !c.userAssigned)) return;
    const own = panes.filter((c) => !c.userAssigned);
    let pane = own.find((c) => !c.studyEntry && !c.isReserved) || own[own.length - 1];
    if (!pane) {
      const counts = DV.ViewportGrid.PANE_COUNT_BY_LAYOUT;
      const larger = Object.keys(counts).find((layout) => counts[layout] > panes.length);
      if (larger) grid.setLayout(larger, { autoFill: false });
      const before = panes.length;
      panes = this._mainPanes();
      pane = larger ? panes[before] : panes[before - 1];
    }
    pane.userAssigned = false;
    this._apply(pane, this._currentAssignment(), this.generation).catch((error) => {
      console.warn("[hanging] the open study could not be kept on the main window", error && error.message ? error.message : error);
    });
  }

  // What the plan has of the open study, on any screen; else its first series with images to read.
  _currentAssignment() {
    const { studyInstanceUID: studyUid, seriesList } = this.entry;
    const planned = [...this.mainPlan, ...this.secondaryPlans.flatMap((p) => p.assignments)].find((a) => a && a.studyUid === studyUid && !a.view);
    if (planned) return planned;
    const first = seriesList.findIndex((series) => DV.classifySeries(series).diagnostic);
    return { study: "current", studyUid, seriesIndex: Math.max(0, first) };
  }

  // The main grid's layout for the plan, with room for the panes that the reader filled.
  _layoutWithReaders() {
    const counts = DV.ViewportGrid.PANE_COUNT_BY_LAYOUT;
    const layout = this._mainLayout();
    const needed = this._mainPanes().reduce((n, c, i) => (c.userAssigned && c.studyEntry ? i + 1 : n), 0);
    if (counts[layout] >= needed) return layout;
    return counts[this.grid.layout] === needed ? this.grid.layout : Object.keys(counts).find((name) => counts[name] >= needed);
  }

  // A protocol the reader just saved describes what is on screen: it is the active one now, with nothing to re-hang.
  markSaved(given) {
    const bound = DV.bindProtocol(given, this.summary, this._related);
    this.protocol = bound ? bound.protocol : given;
    this.finishing = null;
    this.automatic = false;
    this._aimPrior();
    this.renderMenu();
  }

  // ---- menu ----

  _onMenuItem(action, protocolId) {
    if (action === "protocol") {
      const found = this.store.list().concat(DV.BUILTIN_PROTOCOLS).find((p) => p && p.id === protocolId);
      if (found) this.pick(found);
    } else if (action === "compare") this.compareToPrior();
    else if (action === "mpr") this.mprQuad();
    else if (action === "mpr3d") this.mpr3d();
    else if (action === "save") this.onSave();
    else if (action === "reset") {
      this.readerLaidOut = true;
      this.resetToDefault();
    }
    else if (action === "manage") this.onManage();
    else if (action === "state") this.states.open(protocolId);
    else if (action === "save-state") this.states.onSave();
  }

  renderMenu() {
    if (!this.$menu) return;
    const { matching, others } = DV.protocolCandidates(this.summary || {}, this.store.list(), this._related);
    const activeId = this.protocol ? this.protocol.id : null;
    const items = [];
    const header = (text) => items.push($("<li class='dropdown-header'></li>").text(text));
    const divider = () => items.push($("<li class='divider' role='separator'></li>"));
    const item = (label, action, id, checked) => {
      const $link = $("<a href='#' role='menuitem'></a>").attr("data-action", action);
      if (id) $link.attr("data-protocol-id", id);
      $link.append($("<span class='glyphicon glyphicon-ok hp-menu-check' aria-hidden='true'></span>").css("visibility", checked ? "visible" : "hidden"));
      $link.append($("<span class='hp-menu-label'></span>").text(label));
      items.push($("<li></li>").append($link));
    };
    const states = this.states ? this.states.list() : [];
    if (states.length) {
      header(t("Saved for this patient"));
      states.forEach((state) => item(state.name, "state", state.id, false));
    }
    if (others.length || states.length) header(t("For this study"));
    matching.forEach((p) => item(DV.protocolLabel(p), "protocol", p.id, p.id === activeId));
    if (others.length) {
      header(t("Others"));
      others.forEach((p) => item(DV.protocolLabel(p), "protocol", p.id, p.id === activeId));
    }
    divider();
    item(t("Compare to prior"), "compare", null, activeId === HangingController.COMPARE_ID);
    item(t("MPR quad"), "mpr", null, activeId === HangingController.MPR_QUAD_ID);
    if (typeof DV.MprController !== "undefined" && DV.MprController.isVolumeRenderingAvailable()) item(t("MPR + 3D"), "mpr3d", null, activeId === HangingController.MPR_3D_ID);
    divider();
    item(t("Save current layout as my protocol..."), "save");
    if (this.states) item(t("Save the state for this patient..."), "save-state");
    item(t("Reset to default"), "reset");
    item(t("Manage my protocols..."), "manage");
    this.$menu.empty().append(items);
  }

  // ---- what is on screen, for "Save current layout" ----

  // The windows, main first: [{ id, layout, controllers }]; a secondary once it is ready and has panes.
  _windowsForSave() {
    const windows = [{ id: DV.ViewportGrid.MAIN_SURFACE, layout: this.grid.layout, controllers: this._mainPanes() }];
    const surfaces = this.getSurfaceManager();
    const list = surfaces && surfaces.surfaces ? Array.from(surfaces.surfaces.values()).sort((a, b) => a.n - b.n) : [];
    list.forEach((surface) => {
      if (surface.state !== "ready") return;
      const controllers = this.grid.surfaceControllers(surface.id);
      const live = this.grid.surfaces && this.grid.surfaces.get(surface.id);
      if (controllers.length && live && live.layout) windows.push({ id: surface.id, layout: live.layout, controllers });
    });
    return windows;
  }

  // The stored protocol that the panes were last hung by, which "Update" in the Save dialog changes; null for a built-in.
  startedFrom() {
    const id = this.protocol ? this.protocol.id : null;
    return (id && this.store.list().find((p) => p && p.id === id && p.scope !== "builtin")) || null;
  }

  // What hanging-save.js makes a protocol of: every cell of every window that has a pane with a series, main first, as it is
  // now. With panes on more than one window `screens` holds each one's layout, and a pane says which it is on.
  screenForSave() {
    const { paneLink } = this.grid;
    const isShown = (controller) => !!controller.studyEntry && controller.seriesIndex >= 0 && !!controller.selectedSeries;
    const windows = this._windowsForSave().filter((window, i) => i === 0 || window.controllers.some(isShown));
    const multi = windows.length > 1;
    const studies = new Map([[this.entry.studyInstanceUID, this.entry]]);
    const panes = windows.flatMap((window, screen) => window.controllers.map((controller) => {
      const at = multi ? { screen } : {};
      if (!isShown(controller)) return { ...at, blank: true };
      const entry = controller.studyEntry;
      studies.set(entry.studyInstanceUID, entry);
      const { look, leftOut } = DV.hangingLook.lookOf(controller);
      const pane = { ...at, studyUid: entry.studyInstanceUID, seriesIndex: controller.seriesIndex, look, leftOut, linked: DV.hangingLook.linkedOf(paneLink, controller) };
      const mpr = controller.mprController.active ? controller.mprController : null;
      if (mpr && ["axial", "coronal", "sagittal", "3d"].includes(mpr.currentView)) pane.view = mpr.currentView;
      if (mpr && mpr.currentView === "oblique") pane.leftOut = [...leftOut, "oblique"];
      // A 3D pane keeps its preset and the standard side it is seen from (a free orbit is seen from the front again).
      if (pane.view === "3d") {
        const state = mpr.getVolumeState();
        if (state && state.preset) pane.preset = state.preset;
        const side = DV.vrStandardViewOf(mpr.rowDir, mpr.colDir);
        if (side) pane.camera = side;
      }
      const fuse = pane.view === "3d" ? null : DV.hangingLook.fuseOf(controller);
      if (fuse) {
        pane.fuse = { studyUid: fuse.studyUid, seriesIndex: entry.seriesList.indexOf(fuse.series), look: fuse.look };
        pane.leftOut = [...pane.leftOut, ...fuse.leftOut];
      }
      if (controller.displayRule) pane.display = controller.displayRule;
      return pane;
    }));
    return {
      open: this.entry.studyInstanceUID,
      studies: [...studies].map(([uid, entry]) => ({ uid, seriesList: entry.seriesList, summary: this._summaryForSave(entry) })),
      related: this._relatedForSave(studies),
      panes: panes.some((pane) => !pane.blank) ? panes : [],
      layout: this.grid.layout,
      link: paneLink.enabled,
      ...(multi ? { screens: windows.map((window) => ({ layout: window.layout })) } : {}),
    };
  }

  // With the names and numbers of the patient, so that none of them is stored as a word of a description.
  _summaryForSave(entry) {
    const { PatientName, PatientID, AccessionNumber } = entry.metadata || {};
    return { ...DV.studySummary(entry), patientName: PatientName, patientId: PatientID, accessionNumber: AccessionNumber };
  }

  // The patient's studies; one on screen that the search didn't name is among them.
  _relatedForSave(studies) {
    const rows = (this._related || []).slice();
    for (const [uid, entry] of studies) if (!rows.some((row) => row.studyInstanceUID === uid)) rows.push(DV.studySummary(entry));
    return rows;
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { HangingController };

// What other files use.
Object.assign(DV, { HangingController });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
