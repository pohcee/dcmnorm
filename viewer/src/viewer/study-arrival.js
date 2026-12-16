/**
 * StudyArrival: what the viewer does while a study is still coming in, for a source that says so (studyState, "studychanged":
 * src/core/storage/storage-source.js). Without one it isn't made.
 *
 *  - A change is applied in two steps. What is wrong on the screen now (an object replaced or withdrawn) goes at once, in
 *    the event itself. Then, one run at a time per study, the metadata is read again where it has something new, and panes,
 *    series panel and prefetch take what came. What the reader is doing stays: pane contents, position, window, zoom,
 *    measurements.
 *  - Every pane says when its study or its series isn't all there, or has an image that failed (.hud-arrival), and so do the
 *    status bar (#arrival-status) and the series panel. The wording comes from here only (arrivalText).
 *  - The source is told what the panes show (demand): what of it isn't here is asked of the host.
 */
(function (DV, $) {

const FAILURES_NAMED = 8;

const images = (n) => `${n} image${n === 1 ? "" : "s"}`;

// One line per failure, for a title.
function failureLines(failures) {
  const lines = failures.slice(0, FAILURES_NAMED).map((f) => {
    const which = f.number !== undefined && f.number !== null && f.number !== "" ? `Image ${f.number}` : `Object ${f.sop}`;
    return `${which}: ${f.message || "it failed"}${f.retrying ? " (trying again)" : ""}`;
  });
  if (failures.length > FAILURES_NAMED) lines.push(`and ${failures.length - FAILURES_NAMED} more`);
  return lines.join("\n");
}

// What a state (StudySource.studyState's, or one of its series) is called -> {text, title, failed}, or null when all of it is
// here. what: "Study" | "Series". A study whose list isn't complete is incomplete whatever has come.
function arrivalText(what, state) {
  if (!state) return { text: `${what} incomplete`, title: "", failed: 0 };
  if (state.done) return null;
  const failed = state.failed ? `, ${state.failed} failed` : "";
  const counted = state.complete < state.total || state.failed ? `${state.complete} of ${images(state.total)}${failed}` : `${images(state.complete)} so far`;
  const title = [state.failed ? failureLines(state.failures) : "", "Do not take what is shown for all of it."].filter(Boolean).join("\n");
  return { text: `${what} incomplete: ${counted}`, title, failed: state.failed };
}

class StudyArrival {
  // studyUid: the opened study. onStudyChanged(entry): its metadata may have changed. onFirstSeries(entry): the opened study
  // had nothing to lay out until now.
  constructor({ source, studyStore, grid, seriesPanel, hanging, studyUid, onStudyChanged, onFirstSeries }) {
    Object.assign(this, { source, studyStore, grid, seriesPanel, hanging, studyUid, onStudyChanged, onFirstSeries });
    this.closed = false;
    this._states = new Map(); // study uid -> its state, until the next change
    this._waiting = new Map(); // study uid -> {reload, sops} to apply
    this._running = new Set();
    this._positions = new Map(); // pane -> {series, at, direction} of the last look
    source.on("studychanged", (event) => this._changed(event));
    seriesPanel.arrivalOf = (uid) => this.stateOf(uid);
    const previous = grid.onPanesChanged;
    grid.onPanesChanged = () => {
      if (previous) previous();
      this.panesChanged();
    };
  }

  stateOf(studyUid) {
    const known = this._states.get(studyUid);
    if (known) return known;
    const state = this.source.studyState(studyUid);
    if (state) this._states.set(studyUid, state);
    return state;
  }

  _panesOf(studyUid) {
    return this.grid.controllers.filter((c) => !c.destroyed && c.studyEntry && c.studyEntry.studyInstanceUID === studyUid);
  }

  // ---- changes ----

  _changed({ studyUid, layout, summary, replaced, reread, arrived, failed }) {
    if (this.closed) return;
    this._states.delete(studyUid);
    if (replaced.size) {
      for (const pane of this._panesOf(studyUid)) pane.contentReplaced(replaced);
      this.seriesPanel.contentReplaced(studyUid, replaced);
    }
    for (const pane of this.grid.controllers) if (pane._fusion) pane._fusion.onContentChanged(studyUid);
    this.refresh();
    const waiting = this._waiting.get(studyUid) || { reload: false, sops: new Set() };
    waiting.reload = waiting.reload || layout || summary || replaced.size > 0 || reread.size > 0;
    for (const set of [replaced, reread, arrived, failed]) for (const sop of set) waiting.sops.add(sop);
    this._waiting.set(studyUid, waiting);
    this._apply(studyUid);
  }

  async _apply(studyUid) {
    if (this._running.has(studyUid)) return;
    this._running.add(studyUid);
    try {
      while (!this.closed && this._waiting.has(studyUid)) {
        const entry = this.studyStore.getEntry(studyUid);
        // Not asked for by the viewer, or on its way: that answer has it.
        if (!entry) {
          this._waiting.delete(studyUid);
          return;
        }
        await entry.loadPromise;
        const { reload, sops } = this._waiting.get(studyUid);
        this._waiting.delete(studyUid);
        if (reload) await this.studyStore.reloadStudyMetadata(studyUid);
        if (this.closed) return;
        this._reloaded(entry, reload, sops);
      }
    } catch (error) {
      if (!this.closed) console.warn("[viewer] a change of the study could not be applied", error && error.message ? error.message : error);
    } finally {
      this._running.delete(studyUid);
    }
  }

  _reloaded(entry, reload, sops) {
    const studyUid = entry.studyInstanceUID;
    if (reload && studyUid === this.studyUid) this.onStudyChanged(entry);
    if (reload && this.hanging.protocol) this.hanging.seriesArrived(entry);
    else if (reload && studyUid === this.studyUid && entry.seriesList.length) this.onFirstSeries(entry);
    this.studyStore.enqueueArrived(studyUid, sops);
    for (const pane of this._panesOf(studyUid)) pane.arrivalChanged(reload ? null : sops);
    this.seriesPanel.refreshArrived(studyUid, sops);
    if (reload) this.grid._updatePriorLabels();
    this.refresh();
  }

  // ---- what is said ----

  // Another series, image or pane: its label, and what it waits for.
  panesChanged() {
    if (this.closed) return;
    this._labelPanes();
    this._demandSoon();
  }

  // A pane went to another image: what it waits for is another one.
  imageSelected() {
    if (!this.closed) this._demandSoon();
  }

  refresh() {
    if (this.closed) return;
    const text = arrivalText("Study", this.stateOf(this.studyUid));
    this._say($("#arrival-status"), text);
    $("#arrival-status").toggleClass("label-danger", !!(text && text.failed)).toggleClass("label-warning", !(text && text.failed));
    this._labelPanes();
    this.seriesPanel.refreshArrival();
    this._demandSoon();
  }

  _labelPanes() {
    for (const pane of this.grid.controllers) if (!pane.destroyed) this._say(pane.$root.find(".hud-arrival"), this.paneText(pane));
  }

  // Of a pane: its series where that isn't all here, else its study. An empty pane speaks for the opened study.
  paneText(pane) {
    const state = this.stateOf(pane.studyEntry ? pane.studyEntry.studyInstanceUID : this.studyUid);
    const series = state && pane.selectedSeries ? state.series.get(pane.selectedSeries.seriesInstanceUID) : null;
    const ofSeries = series && (series.complete < series.total || series.failed) ? arrivalText("Series", series) : null;
    return ofSeries || arrivalText("Study", state);
  }

  _say($label, text) {
    if ($label.text() !== (text ? text.text : "")) $label.text(text ? text.text : "");
    $label.attr("title", text ? text.title : "").attr("data-failed", text && text.failed ? "true" : null).prop("hidden", !text);
  }

  // ---- demand ----

  _demandSoon() {
    if (!this.closed && typeof this.source.demand === "function") this.source.demand(() => this.shown());
  }

  // What the panes show and what comes next, as the source takes it (src/core/storage/demand.js demandOf). The active pane is
  // the first one; a pane's direction is the way its last image differs from the one before.
  shown() {
    const { controllers, activeController } = this.grid;
    const panes = [activeController, ...controllers.filter((c) => c !== activeController)].filter((c) => c && !c.destroyed && c.studyEntry && c.selectedSeries);
    const pictures = [];
    for (const entry of this.studyStore.entries.values()) {
      if (!entry.loaded || !this.seriesPanel.isPanelExpanded(entry.studyInstanceUID)) continue;
      for (const { representative: picture } of entry.seriesList) {
        if (!picture || !picture.sopInstanceUID || !this.source.instanceState(entry.studyInstanceUID, picture.sopInstanceUID)) continue;
        pictures.push({ studyUid: entry.studyInstanceUID, sop: picture.sopInstanceUID, frame: picture.frameIndex || 0, frames: DV.getFrameCountForInstance(picture) });
      }
    }
    return { panes: panes.map((pane) => this._shownIn(pane)), pictures, next: this._nextSeries(panes) };
  }

  _shownIn(pane) {
    const { studyInstanceUID } = pane.studyEntry;
    const series = pane.selectedSeries.seriesInstanceUID;
    const images = DV.getSeriesImageInstances(pane.selectedSeries).map((image) => ({ sop: image.sopInstanceUID, frames: DV.getFrameCountForInstance(image) }));
    const isVolume = pane.mprController.active || pane.mprController.buildingVolume || !pane.getSelectedImageInstance();
    const at = { image: pane.selectedSeriesImageIndex, frame: pane.selectedFrameIndex || 0 };
    const before = this._positions.get(pane);
    const isSame = before && before.series === pane.selectedSeries;
    const went = isSame ? Math.sign(at.image - before.at.image || at.frame - before.at.frame) : 0;
    const direction = went || (isSame ? before.direction : 1);
    this._positions.set(pane, { series: pane.selectedSeries, at, direction });
    const tiles = !isVolume && pane.tileMode && pane.tileMode.active ? pane.tileMode.shownPositions() : [];
    const shown = isVolume ? [] : tiles.length ? tiles : [at];
    return { studyUid: studyInstanceUID, series, images, shown, direction };
  }

  // The next series of the active pane's study that no pane shows and that isn't all here.
  _nextSeries(panes) {
    const [lead] = panes;
    if (!lead) return null;
    const shown = new Set(panes.map((pane) => pane.selectedSeries.seriesInstanceUID));
    const studyUid = lead.studyEntry.studyInstanceUID;
    const state = this.stateOf(studyUid);
    const isHere = ({ seriesInstanceUID }) => {
      const of = state && state.series.get(seriesInstanceUID);
      return !of || of.complete >= of.total;
    };
    const next = lead.studyEntry.seriesList.slice(lead.seriesIndex + 1).find((series) => !shown.has(series.seriesInstanceUID) && !isHere(series));
    return next ? { studyUid, series: next.seriesInstanceUID } : null;
  }

  close() {
    this.closed = true;
    this._positions.clear();
    this._states.clear();
    this._waiting.clear();
  }
}

// What other files use.
Object.assign(DV, { StudyArrival, arrivalText });
if (typeof module !== "undefined" && module.exports) module.exports = { StudyArrival, arrivalText };
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
