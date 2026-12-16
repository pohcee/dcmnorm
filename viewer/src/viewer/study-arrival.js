/**
 * StudyArrival: what the viewer does while a study is still coming in, for a source that says so (studyState, "studychanged":
 * src/core/storage/storage-source.js). Without one it isn't made.
 *
 *  - A change is applied in two steps. What is wrong on the screen now (an object replaced, withdrawn or removed) goes at
 *    once, in the event itself, from everything that shows a study (src/viewer/study-views.js). Then, one run at a time per
 *    study, the metadata is read again where it has something new, and panes, series panel and prefetch take what came. What
 *    the reader is doing stays: pane contents, position, window, zoom, measurements.
 *  - Every pane says when its study or its series isn't all there, or has an image that failed (.hud-arrival), and so do the
 *    status bar (#arrival-status) and the series panel. The wording comes from here only (arrivalText,
 *    missingText).
 *  - The source is told what the panes are waiting for (demand), at most every DEMAND_MS.
 */
(function (DV, $) {

const DEMAND_MS = 100;
const FAILURES_NAMED = 8;

// One line per failure, for a title.
function failureLines(failures, named = FAILURES_NAMED) {
  const lines = failures.slice(0, named).map((f) => {
    const which = f.number !== undefined && f.number !== null && f.number !== "" ? `Image ${f.number}` : `Object ${f.sop}`;
    return `${which}: ${f.message || "it failed"}${f.retrying ? " (trying again)" : ""}`;
  });
  if (failures.length > named) lines.push(`and ${failures.length - named} more`);
  return lines.join("\n");
}

// What a state (StudySource.studyState's, or one of its series) is called -> {text, title, failed}, or null when all of it is
// here. what: "Study" | "Series"; of: what is counted. A study whose list isn't complete is incomplete whatever has come.
function arrivalText(what, state, of = "image") {
  if (!state) return { text: `${what} incomplete`, title: "", failed: 0 };
  if (state.done) return null;
  const failed = state.failed ? `, ${state.failed} failed` : "";
  const images = (n) => `${n} ${of}${n === 1 ? "" : "s"}`;
  const counted = state.complete < state.total || state.failed ? `${state.complete} of ${images(state.total)}${failed}` : `${images(state.complete)} so far`;
  const title = [state.failed ? failureLines(state.failures) : "", `Not all ${of}s are here.`].filter(Boolean).join("\n");
  return { text: `${what} incomplete: ${counted}`, title, failed: state.failed };
}

// Why an object isn't shown, for where it would be. which: "Image 3 of 8"; state: StudySource.instanceState's. The reason is
// in plain words; what a decoder said about it is in `state.error.detail`.
function missingText(which, state) {
  const kind = state ? state.state : "arriving";
  if (kind === "removed") return `${which} was removed from the study`;
  if (kind !== "failed") return `${which} has not arrived yet`;
  const error = state.error || {};
  const verb = error.code === "DV_DATA_DAMAGED" ? "shown" : "loaded";
  return `${which} could not be ${verb}: ${error.message || "it failed"}${error.retrying ? ". Trying again." : ""}`;
}

class StudyArrival {
  // studyUid: the opened study. onFirstSeries(entry): it had nothing to lay out until now.
  constructor({ source, studyStore, grid, seriesPanel, hanging, studyUid, onFirstSeries }) {
    Object.assign(this, { source, studyStore, grid, seriesPanel, hanging, studyUid, onFirstSeries });
    this.closed = false;
    this._states = new Map(); // study uid -> its state, until the next change
    this._waiting = new Map(); // study uid -> {reload, sops} to apply
    this._running = new Set();
    this._demandTimer = null;
    this._demandedAt = -Infinity;
    source.on("studychanged", (event) => this._changed(event));
    this._onDetails = (event) => {
      if (event.type === "keydown" && event.key !== "Escape") return;
      this._showDetails(event.type === "click" && $("#arrival-details").prop("hidden"));
    };
    $("#arrival-status").on("click keydown", this._onDetails);
    seriesPanel.seriesTextOf = (uid, series) => this.seriesText(uid, series);
    seriesPanel.arrivalOf = (uid) => this.stateOf(uid);
    seriesPanel.patientLineOf = (study) => grid.patientLineOf(study);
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

  // ---- changes ----

  _changed({ studyUid, layout, summary, replaced, reread, arrived, failed }) {
    if (this.closed) return;
    this._states.delete(studyUid);
    if (replaced.size) {
      this._tell("replaced", { studyUid, sops: replaced });
      this.studyStore.dropReplacedPictures(replaced);
    }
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
    if (reload && this.hanging.protocol) this.hanging.seriesArrived(entry);
    else if (reload && studyUid === this.studyUid && entry.seriesList.length) this.onFirstSeries(entry);
    this.studyStore.enqueueArrived(studyUid, sops);
    this._tell("reread", { studyUid, sops, entry, metadata: reload });
    this.refresh();
  }

  _tell(what, change) {
    const { grid, seriesPanel, studyStore, source } = this;
    DV.studyViews.tell(what, { ...change, grid, seriesPanel, studyStore, source });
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
    this._showDetails(!!text && !$("#arrival-details").prop("hidden"));
    this._labelPanes();
    this.seriesPanel.refreshArrival();
    this._demandSoon();
  }

  // Every failure of the opened study, under the status bar's button.
  _showDetails(open) {
    const state = open ? this.stateOf(this.studyUid) : null;
    const text = state ? arrivalText("Study", state) : null;
    const lines = text ? [state.failed ? failureLines(state.failures, Infinity) : "", "Not all images are here."].filter(Boolean).join("\n") : "";
    $("#arrival-details").text(lines).prop("hidden", !lines);
    $("#arrival-status").attr("aria-expanded", String(!!lines));
  }

  // Of one series: {text, title, failed}, or null when it is all here (the study may not be). One object of many frames is
  // counted in frames: they can be seen before the object is whole.
  seriesText(studyUid, series) {
    const state = this.stateOf(studyUid);
    const of = state && series ? state.series.get(series.seriesInstanceUID) : null;
    if (!of || !(of.complete < of.total || of.failed)) return null;
    const image = of.total === 1 && !of.failed ? DV.getSeriesImageInstances(series)[0] : null;
    const frames = image ? DV.getFrameCountForInstance(image) : 1;
    if (frames <= 1) return arrivalText("Series", of);
    let here = 0;
    for (let i = 0; i < frames; i += 1) if (this.studyStore.imageArrived(image, i)) here += 1;
    return arrivalText("Series", { ...of, complete: Math.min(here, frames - 1), total: frames }, "frame");
  }

  _labelPanes() {
    for (const pane of this.grid.controllers) if (!pane.destroyed) this._say(pane.$root.find(".hud-arrival"), this.paneText(pane));
  }

  // Of a pane: its series where that isn't all here, else its study. An empty pane speaks for the opened study.
  paneText(pane) {
    const uid = pane.studyEntry ? pane.studyEntry.studyInstanceUID : this.studyUid;
    return this.seriesText(uid, pane.selectedSeries) || arrivalText("Study", this.stateOf(uid));
  }

  _say($label, text) {
    if ($label.text() !== (text ? text.text : "")) $label.text(text ? text.text : "");
    $label.attr("title", text ? text.title : "").attr("data-failed", text && text.failed ? "true" : null).prop("hidden", !text);
  }

  // ---- demand ----

  _demandSoon() {
    if (this._demandTimer !== null || typeof this.source.demand !== "function") return;
    this._demandTimer = setTimeout(() => {
      this._demandTimer = null;
      if (this.closed) return;
      this._demandedAt = performance.now();
      this.source.demand(this.wanted());
    }, Math.max(0, this._demandedAt + DEMAND_MS - performance.now()));
  }

  // The DemandItems (contract section 4), each with its study: the image of each pane, the active pane's first; the rest of
  // the panes' series; the pictures of the series panel; the next series that no pane shows. Only what isn't here.
  wanted() {
    const items = [];
    const said = new Set();
    const add = (studyUid, key, item) => {
      if (said.has(`${studyUid}/${key}`)) return;
      said.add(`${studyUid}/${key}`);
      items.push({ studyUid, ...item });
    };
    const { controllers, activeController } = this.grid;
    const panes = [activeController, ...controllers.filter((c) => c !== activeController)].filter((c) => c && !c.destroyed && c.studyEntry && c.selectedSeries);
    const here = (uid, series) => {
      const state = this.stateOf(uid);
      const of = state && state.series.get(series.seriesInstanceUID);
      return !of || of.complete >= of.total;
    };
    const addImage = (image, frameIndex, priority) => {
      if (!image || this.studyStore.imageArrived(image, frameIndex)) return;
      const frames = DV.getFrameCountForInstance(image) > 1 ? { frames: [frameIndex, 1] } : {};
      add(image.studyInstanceUID, `${image.sopInstanceUID}:${frameIndex}`, { sop: image.sopInstanceUID, ...frames, priority });
    };
    const addSeries = (uid, series, priority) => {
      if (series && !here(uid, series)) add(uid, series.seriesInstanceUID, { series: series.seriesInstanceUID, priority });
    };
    for (const pane of panes) {
      const uid = pane.studyEntry.studyInstanceUID;
      const image = pane.getSelectedImageInstance();
      const tiles = pane.tileMode && pane.tileMode.active ? pane.tileMode : null;
      if (tiles) {
        const images = DV.getSeriesImageInstances(pane.selectedSeries);
        for (let i = 0, at; (at = tiles.cellPosition(i)); i += 1) addImage(images[at.imageIndex], at.frameIndex, "interactive");
      } else if (pane.mprController.active || pane.mprController.buildingVolume || !image) addSeries(uid, pane.selectedSeries, "interactive");
      else addImage(image, pane.selectedFrameIndex || 0, "interactive");
    }
    for (const pane of panes) addSeries(pane.studyEntry.studyInstanceUID, pane.selectedSeries, "visible");
    for (const entry of this.studyStore.entries.values()) {
      if (!entry.loaded || !this.seriesPanel.isPanelExpanded(entry.studyInstanceUID)) continue;
      for (const series of entry.seriesList) {
        const picture = series.representative;
        if (picture && picture.sopInstanceUID && this.source.instanceState(entry.studyInstanceUID, picture.sopInstanceUID)) {
          addImage({ ...picture, studyInstanceUID: entry.studyInstanceUID }, picture.frameIndex || 0, "thumbnail");
        }
      }
    }
    const lead = panes[0];
    if (lead) {
      const shown = new Set(panes.map((pane) => pane.selectedSeries.seriesInstanceUID));
      const uid = lead.studyEntry.studyInstanceUID;
      addSeries(uid, lead.studyEntry.seriesList.slice(lead.seriesIndex + 1).find((series) => !shown.has(series.seriesInstanceUID) && !here(uid, series)), "next");
    }
    return items;
  }

  close() {
    this.closed = true;
    clearTimeout(this._demandTimer);
    $("#arrival-status").off("click keydown", this._onDetails);
    this._states.clear();
    this._waiting.clear();
  }
}

// What other files use.
Object.assign(DV, { StudyArrival, arrivalText, missingText });
if (typeof module !== "undefined" && module.exports) module.exports = { StudyArrival, arrivalText, missingText };
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
