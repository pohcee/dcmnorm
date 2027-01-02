/**
 * StudyArrival: what the viewer does while a study is still coming in, for a source that says so (studyState, "studychanged":
 * src/core/storage/storage-source.js). Without one it isn't made.
 *
 *  - A change is applied in two steps. What is wrong on the screen now (an object replaced, withdrawn or removed) goes at
 *    once, in the event itself, from everything that shows a study (src/viewer/study-views.js). Then, one run at a time per
 *    study, the metadata is read again where it has something new, and panes, series panel and prefetch take what came. What
 *    the reader is doing stays: pane contents, position, window, zoom, measurements.
 *  - Reading the metadata again takes longer the larger the study is. What only adds to it is therefore taken together while
 *    every pane has its picture: between two runs the page has REST times as long for the reader as the last one took.
 *  - A pane says nothing of how far its study or series has come: while images of its series are still to come it has a
 *    thin line at its foot (.pane-arrival, what it waits for in its title), which goes once the series is here. An image of
 *    it that failed is said, with the reason and "Try again" (.hud-failure, or beside the pane's own note). The status row
 *    (#arrival-status) says that the study is loading in one line that stays until it is all here (DV.statusText; the
 *    count in its title, how much has come in its own line), and the series panel says how far the study and each series
 *    has come. The wording comes from here (arrivalText, missingText) and from load-status.js.
 *  - The source is told what the panes show (demand): what of it isn't here is asked of the host.
 */
(function (DV, $) {
// Without DVI18n or require (a bare script context): English.
const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : typeof require === "function" ? require("./i18n.js") : (() => {
  const fill = (text, p) => text.replace(/\{(\w+)\}/g, (all, k) => (p && Object.hasOwn(p, k) ? String(p[k]) : all));
  return { t: fill, tn: (one, other, n, p) => fill(n === 1 ? one : other, { ...p, n }) };
})();

// What a state (StudySource.studyState's, or one of its series) is called -> {text, title, failed}, or null when all of it is
// here. what: "Study" | "Series"; of: what is counted ("image" | "frame"). A study whose list isn't complete is incomplete
// whatever has come. `counted` is the count alone ("6 of 7 images"), for a sentence of another's; `short` that without
// what is counted ("6 of 7"), for a thumbnail.
function arrivalText(what, state, of = "image") {
  const isStudy = what === "Study";
  if (!state) return { text: isStudy ? t("Study incomplete") : t("Series incomplete"), title: "", failed: 0 };
  // An image whose details are only read again is here (renewing): a correction takes nothing back.
  const here = state.complete + (state.renewing || 0);
  if (state.done || state.whole) return null;
  const isFrame = of === "frame";
  let counted;
  let short;
  if (here < state.total || state.failed) {
    const params = { here };
    counted = isFrame ? tn("{here} of {n} frame", "{here} of {n} frames", state.total, params) : tn("{here} of {n} image", "{here} of {n} images", state.total, params);
    short = t("{here} of {total}", { here, total: state.total });
    if (state.failed) {
      counted = t("{counted}, {failed} failed", { counted, failed: state.failed });
      short = t("{counted}, {failed} failed", { counted: short, failed: state.failed });
    }
  } else {
    counted = isFrame ? tn("{n} frame so far", "{n} frames so far", here) : tn("{n} image so far", "{n} images so far", here);
    short = t("{count} so far", { count: here });
  }
  const notAll = isFrame ? t("Not all frames are here.") : t("Not all images are here.");
  const title = [state.failed ? DV.failureLines(state.failures) : "", notAll].filter(Boolean).join("\n");
  const text = isStudy ? t("Study incomplete: {counted}", { counted }) : t("Series incomplete: {counted}", { counted });
  return { text, counted, short, title, failed: state.failed };
}

// Why an object isn't shown, for where it would be. which: "Image 3 of 8", in the viewer's language; state: StudySource.instanceState's; again:
// the reader can try it again (a button beside the words, which then don't also say that it is tried again). The
// reason is in plain words; what a decoder said about it is in `state.error.detail`.
function missingText(which, state, { again = false } = {}) {
  const kind = state ? state.state : "arriving";
  if (kind === "removed") return t("{which} was removed from the study", { which });
  if (kind !== "failed") return t("{which} has not arrived yet", { which });
  const error = state.error || {};
  const params = { which, reason: error.message || t("it failed") };
  const said = error.code === "DV_DATA_DAMAGED" ? t("{which} could not be shown: {reason}", params) : t("{which} could not be loaded: {reason}", params);
  return error.retrying && !again ? t("{reason}. Trying again.", { reason: said }) : said;
}

const REST = 20;
const REST_MAX_MS = 1000;
// The steps of one run are tasks of their own: the page draws and takes input between them.
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

class StudyArrival {
  // studyUid: the opened study. onFirstSeries(entry): it had nothing to lay out until now.
  constructor({ source, studyStore, grid, seriesPanel, hanging, studyUid, onFirstSeries }) {
    Object.assign(this, { source, studyStore, grid, seriesPanel, hanging, studyUid, onFirstSeries });
    this.closed = false;
    this._states = new Map(); // study uid -> its state, until the next change
    this._waiting = new Map(); // study uid -> {reload, sops, corrected: Set(sop)} to apply
    this._running = new Set();
    this._taking = new Map(); // study uid -> the one that the run that is on applies
    this._failed = new Map(); // study uid -> one whose metadata could not be read: taken along with the next change
    this._applied = new Map(); // study uid -> the end of the latest run
    this._rests = new Map(); // study uid -> {until, timer}: what only adds to the study waits until then
    DV.studyViews.rereading = this._rereading = (uid, sops, asked) => {
      this._hurry(uid);
      if (this._running.has(uid)) return { done: this._applied.get(uid), isKnown: true };
      return typeof source.changing === "function" ? source.changing(uid, sops, asked) : null;
    };
    DV.studyViews.headerVersion = this._headerVersion = (uid, sop) =>
      (typeof source.headerVersion === "function" ? source.headerVersion(uid, sop) : "");
    this._positions = new Map(); // pane -> {series, at, direction} of the last look
    source.on("studychanged", (event) => this._changed(event));
    this._onDetails = (event) => {
      if (event.type === "keydown" && event.key !== "Escape") return;
      this._showDetails(event.type === "click" && $("#arrival-details").prop("hidden"));
    };
    $("#arrival-status").on("click keydown", this._onDetails);
    seriesPanel.seriesTextOf = (uid, series) => this.seriesText(uid, series);
    seriesPanel.arrivalOf = (uid) => this.stateOf(uid);
    seriesPanel.loadTextOf = (uid) => DV.loadText(this.stateOf(uid), { isOffline: this.status.isOffline, isStalled: uid === this.studyUid && this.status.isStalled });
    seriesPanel.tryAgain = (uid, series) => source.tryAgain(uid, series.seriesInstanceUID);
    this.status = new DV.LoadStatus({ say: (words) => $("#load-announced").text(words), onConnection: () => this.refresh() });
    seriesPanel.patientDetailsOf = (study) => grid.patientDetailsOf(study);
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

  /** Whether the source has something new of the instance that the study's metadata here doesn't have yet. */
  isBehind(studyUid, sop) {
    const unapplied = [this._waiting, this._taking, this._failed].map((news) => news.get(studyUid));
    if (unapplied.some((news) => news && (news.sops.has(sop) || news.corrected.has(sop)))) return true;
    return typeof this.source.untold === "function" && this.source.untold(studyUid, sop);
  }

  /** Whether the source said that the instance's header is another one, which the study's metadata here doesn't have yet. */
  isCorrected(studyUid, sop) {
    return [this._waiting, this._taking, this._failed].some((all) => all.has(studyUid) && all.get(studyUid).corrected.has(sop));
  }

  // ---- changes ----

  _changed({ studyUid, layout, summary, replaced, reread, arrived, failed, corrected = [] }) {
    if (this.closed) return;
    this._states.delete(studyUid);
    if (replaced.size) {
      this._tell("replaced", { studyUid, sops: replaced });
      this.studyStore.dropReplacedPictures(replaced);
    }
    this.refresh();
    const waiting = this._waiting.get(studyUid) || this._failed.get(studyUid) || { reload: false, sops: new Set(), corrected: new Set() };
    this._failed.delete(studyUid);
    waiting.reload = waiting.reload || layout || summary || replaced.size > 0 || reread.size > 0;
    for (const set of [replaced, reread, arrived, failed]) for (const sop of set) waiting.sops.add(sop);
    for (const sop of corrected) waiting.corrected.add(sop);
    // What the reader has is wrong, or failed: that is not put off.
    waiting.isUrgent = waiting.isUrgent || !!(replaced.size || reread.size || failed.size || corrected.length || corrected.size);
    this._waiting.set(studyUid, waiting);
    this._start(studyUid);
  }

  async _apply(studyUid) {
    if (this._running.has(studyUid)) return;
    this._running.add(studyUid);
    try {
      while (!this.closed && this._waiting.has(studyUid) && !this._restLeft(studyUid)) {
        const entry = this.studyStore.getEntry(studyUid);
        // Not asked for by the viewer, or on its way: that answer has it.
        if (!entry) {
          this._waiting.delete(studyUid);
          return;
        }
        await entry.loadPromise;
        const began = performance.now();
        const news = this._waiting.get(studyUid);
        const { reload, sops } = news;
        this._waiting.delete(studyUid);
        this._taking.set(studyUid, news);
        if (reload) {
          try {
            await this.studyStore.reloadStudyMetadata(studyUid, { turn });
            this._taking.delete(studyUid); // it is in: what is drawn in the page's turn is of the new metadata (isBehind)
            await turn();
          } catch (error) {
            this._keepFailed(studyUid, news);
            throw error;
          }
        }
        this._taking.delete(studyUid);
        if (this.closed) return;
        this._reloaded(entry, reload, sops);
        const now = performance.now();
        this._rests.set(studyUid, { until: now + Math.min(REST_MAX_MS, REST * (now - began)), timer: null });
      }
    } catch (error) {
      if (!this.closed) console.warn("[viewer] a change of the study could not be applied", error && error.message ? error.message : error);
    } finally {
      this._taking.delete(studyUid);
      this._running.delete(studyUid);
      this._start(studyUid); // what waits for the end of the rest
    }
  }

  // ---- the pace ----

  _isUrgent(studyUid) {
    const waiting = this._waiting.get(studyUid);
    return !waiting || !!waiting.isUrgent || this.grid.controllers.some((pane) => pane && !pane.destroyed && (pane.waitsForImage || pane.awaitedImage || pane.isReserved));
  }

  // How long what came is to wait yet, in ms.
  _restLeft(studyUid) {
    const rest = this._rests.get(studyUid);
    return !rest || this._isUrgent(studyUid) ? 0 : Math.max(0, rest.until - performance.now());
  }

  // Applies what waits for the study, now or once the page had its rest.
  _start(studyUid) {
    if (this.closed || this._running.has(studyUid) || !this._waiting.has(studyUid)) return;
    const rest = this._rests.get(studyUid);
    const left = this._restLeft(studyUid);
    if (rest) clearTimeout(rest.timer);
    if (left) rest.timer = setTimeout(() => this._start(studyUid), left);
    else this._applied.set(studyUid, this._apply(studyUid));
  }

  // The latest of the study is asked for now.
  _hurry(studyUid) {
    const waiting = this._waiting.get(studyUid);
    if (!waiting) return;
    waiting.isUrgent = true;
    this._start(studyUid);
  }

  // The metadata that the viewer has is still the old one for these instances (isBehind), until it could be read.
  _keepFailed(studyUid, news) {
    const later = this._waiting.get(studyUid); // told of meanwhile: the run ends with the error, and so does this one's turn
    this._waiting.delete(studyUid);
    for (const name of later ? ["sops", "corrected"] : []) for (const sop of later[name]) news[name].add(sop);
    this._failed.set(studyUid, news);
  }

  _reloaded(entry, reload, sops) {
    const studyUid = entry.studyInstanceUID;
    try {
      if (reload && (this.hanging.protocol || this.hanging.finishing)) this.hanging.seriesArrived(entry);
      else if (reload && this.hanging.unlaid && studyUid === this.studyUid && entry.seriesList.length) this.onFirstSeries(entry);
    } catch (error) {
      console.error("[viewer] what came could not be hung", error); // what shows the study is told all the same
    }
    this._settlePanes(entry);
    if (reload && this.onReloaded) this.onReloaded(entry);
    this.studyStore.enqueueArrived(studyUid, sops);
    this._tell("reread", { studyUid, sops, entry, metadata: reload });
    this.refresh();
  }

  // Whether all images of the series are in the study's metadata. counts: the source's seriesExpected.
  _isListed(entry, uid, counts = this._countsOf(entry)) {
    const state = this.stateOf(entry.studyInstanceUID);
    if (!state || (state.listing === "complete" && (state.done || !counts))) return true;
    if (!counts || !counts[uid]) return false;
    const series = ((entry.metadata && entry.metadata.series) || []).find((one) => one.SeriesInstanceUID === uid);
    return !!series && (series.instances || []).length >= counts[uid];
  }

  _countsOf(entry) {
    return typeof this.source.seriesExpected === "function" ? this.source.seriesExpected(entry.studyInstanceUID) : null;
  }

  // Whether more images of the series are about to be listed: of a source that says how many it has.
  isStillListed(entry, uid) {
    const counts = this._countsOf(entry);
    return !!counts && !!counts[uid] && !this._isListed(entry, uid, counts);
  }

  // The panes that opened a series before all of its images were listed go to its first one, once that is known and here.
  _settlePanes(entry) {
    DV.eachPane(this.grid.controllers, "the first image of a series", (pane) => {
      if (pane.studyEntry === entry && pane.selectedSeries && typeof pane.settleOnFirstImage === "function") pane.settleOnFirstImage(this._isListed(entry, pane.selectedSeries.seriesInstanceUID));
    });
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

  // A pane went to another image, to or from a volume, or has got another overlay: what it waits for is something else.
  viewChanged() {
    if (!this.closed) this._demandSoon();
  }

  refresh() {
    if (this.closed) return;
    const state = this.stateOf(this.studyUid);
    this.status.watch(state);
    const text = DV.statusText(state, this.status);
    this._say($("#arrival-status"), text);
    const button = $("#arrival-status")[0];
    if (button) button.style.setProperty("--dv-arrived", text && text.share !== undefined ? `${Math.round(text.share * 1000) / 10}%` : "0%");
    const isWrong = !!text && (text.failed > 0 || text.kind === "offline" || text.kind === "stalled");
    $("#arrival-status").toggleClass("label-danger", !!text && text.failed > 0).toggleClass("label-warning", isWrong && !text.failed).toggleClass("label-default", !isWrong);
    this.status.tell(state);
    this._showDetails(!!text && !$("#arrival-details").prop("hidden"));
    this._labelPanes();
    this.seriesPanel.refreshArrival();
    this._demandSoon();
  }

  // Every failure of the opened study, under the status bar's button.
  _showDetails(open) {
    const state = open ? this.stateOf(this.studyUid) : null;
    const text = state ? DV.loadText(state, this.status) : null;
    const lines = text ? [text.failed ? DV.failureLines(state.failures, Infinity) : "", t("Not all images are here.")].filter(Boolean).join("\n") : "";
    $("#arrival-details").text(lines).prop("hidden", !lines);
    $("#arrival-status").attr("aria-expanded", String(!!lines));
  }

  // Of one series: {text, title, failed, reason (why, "" for nothing failed), again (trying again can help), load (for
  // its line, or null), coming (images of it are still to come, and not while offline)}, or null when it is all here (the
  // study may not be). One object of many frames is counted in frames: they can be seen before the object is whole.
  seriesText(studyUid, series) {
    const of = this._seriesState(studyUid, series);
    if (!of || !(of.complete + (of.renewing || 0) < of.total || of.failed)) return null;
    const counted = this._seriesCount(of, series);
    if (!counted.text) return null;
    const reason = of.failed ? DV.failureReason(of.failures) : "";
    const isOffline = this.status.isOffline;
    const coming = !isOffline && counted.of.complete + (counted.of.renewing || 0) + (counted.of.failed || 0) < counted.of.total;
    return { ...counted.text, reason, again: of.failures.some((f) => f.again), load: isOffline ? null : DV.seriesLoad(counted.of), coming };
  }

  _seriesState(studyUid, series) {
    const state = this.stateOf(studyUid);
    return (state && series && state.series.get(series.seriesInstanceUID)) || null;
  }

  _seriesCount(of, series) {
    const image = of.total === 1 && !of.failed ? DV.getSeriesImageInstances(series)[0] : null;
    const frames = image ? DV.getFrameCountForInstance(image) : 1;
    if (frames <= 1) return { of, text: arrivalText("Series", of) };
    let here = 0;
    for (let i = 0; i < frames; i += 1) if (this.studyStore.imageArrived(image, i)) here += 1;
    const inFrames = { ...of, complete: Math.min(here, frames - 1), total: frames };
    return { of: of.renewing ? of : inFrames, text: arrivalText("Series", inFrames, "frame") };
  }

  _labelPanes() {
    DV.eachPane(this.grid.controllers, "what is missing", (pane) => {
      this._line(pane.$root.find(".pane-arrival"), this.paneText(pane));
      this.labelFailure(pane);
    });
  }

  // A pane's line: there while images of its series are still to come, with what it waits for in its title. No text.
  _line($line, text) {
    const isOn = !!text && !!text.coming;
    if ($line.prop("hidden") === !isOn && (!isOn || $line.attr("title") === text.text)) return;
    $line.attr("title", isOn ? text.text : null).prop("hidden", !isOn);
  }

  // Why images of the pane's series failed, and "Try again" where that can help: under the pane's note when that is
  // about the failure (ViewportController._sayNotHere, which asks for this too), else in its corner.
  labelFailure(pane) {
    const of = this._seriesState(pane.studyEntry && pane.studyEntry.studyInstanceUID, pane.selectedSeries);
    const failures = of ? of.failures : [];
    const isNoted = pane.waitsForImage && pane.$root.find(".viewer-not-here").attr("data-state") === "failed";
    const selected = isNoted && !pane.mprController.active ? pane.getSelectedImageInstance() : null;
    const own = selected ? failures.filter((f) => f.sop === selected.sopInstanceUID) : failures;
    const isNotedAgain = isNoted && (pane.drawAgain || own.some((f) => f.again));
    const isAgain = failures.some((f) => f.again);
    pane.$root.find(".viewer-again").prop("hidden", !isNotedAgain);
    const $line = pane.$root.find(".hud-failure").prop("hidden", !failures.length || (isNoted && (isNotedAgain || !isAgain)));
    const { number } = failures[0] || {};
    const why = failures.length ? DV.failureReason(failures) : "";
    const reason = failures.length === 1 && number ? t("Image {number}: {reason}", { number, reason: why }) : why;
    const $text = $line.find(".hud-failure-text");
    if ($text.text() !== reason) $text.text(reason);
    $text.attr("title", failures.length ? DV.failureLines(failures) : "");
    $line.find(".hud-again").prop("hidden", !isAgain);
    pane._sayAlert();
  }

  // Of a pane: its series where that isn't all here (seriesText), else null. Nothing of its study: the status row says
  // that. An empty pane, and one that is kept for something still to come, have none.
  paneText(pane) {
    if (!pane.studyEntry || !pane.selectedSeries) return null;
    return this.seriesText(pane.studyEntry.studyInstanceUID, pane.selectedSeries);
  }

  _say($label, text) {
    if ($label.text() !== (text ? text.text : "")) $label.text(text ? text.text : "");
    $label.attr("title", text ? text.title : "").attr("data-failed", text && text.failed ? "true" : null).prop("hidden", !text);
  }

  // ---- demand ----

  _demandSoon() {
    for (const studyUid of this._rests.keys()) if (this._isUrgent(studyUid)) this._start(studyUid); // a pane waits for an image by now
    if (!this.closed && typeof this.source.demand === "function") this.source.demand(() => this.shown());
  }

  // What the panes on the screen show and what comes next, as the source takes it (src/core/storage/demand.js demandOf). The
  // active pane is the first one; a pane's direction is the way its last image differs from the one before.
  shown() {
    const { controllers, activeController } = this.grid;
    const all = [activeController, ...controllers.filter((c) => c !== activeController)].filter((c) => c && !c.destroyed && c.studyEntry && c.selectedSeries);
    // Not the ones behind a maximized pane; all of them while the viewer itself is hidden.
    const seen = all.filter((c) => c.isOnScreen);
    const panes = seen.length ? seen : all;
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
    // A volume, and a slide (its levels and what is in view are known from all of its files), need the whole series.
    const isWhole = pane.mprController.active || pane.mprController.buildingVolume || pane._slideOwnsPane() || !pane.getSelectedImageInstance();
    const at = { image: pane.selectedSeriesImageIndex, frame: pane.selectedFrameIndex || 0 };
    const before = this._positions.get(pane);
    const isSame = before && before.series === pane.selectedSeries;
    const went = isSame ? Math.sign(at.image - before.at.image || at.frame - before.at.frame) : 0;
    const direction = went || (isSame ? before.direction : 1);
    this._positions.set(pane, { series: pane.selectedSeries, at, direction });
    // What is seen of those before all of it is here: a slide's thumbnail, the image that a volume is built from.
    const begins = isWhole ? (pane._slideOwnsPane() && pane.selectedSeries.slide && pane.selectedSeries.slide.thumbnail) || pane.getSelectedImageInstance() : null;
    const first = begins ? { sop: begins.sopInstanceUID, frame: pane._slideOwnsPane() ? 0 : at.frame, frames: DV.getFrameCountForInstance(begins) } : undefined;
    const tiles = !isWhole && pane.tileMode && pane.tileMode.active ? pane.tileMode.shownPositions() : [];
    // The image that the pane goes to by itself comes before those around the one that it shows until then.
    const awaited = pane.awaitedImage ? images.findIndex(({ sop }) => sop === pane.awaitedImage) : -1;
    const shown = isWhole ? [] : tiles.length ? tiles : [awaited >= 0 ? { image: awaited, frame: 0 } : at];
    // Nothing is fused over single images: both series, whole.
    const overlay = pane._fusion && pane._fusion.overlay;
    const fused = overlay ? [{ studyUid: studyInstanceUID, series }, { studyUid: overlay.studyEntry.studyInstanceUID, series: overlay.seriesInfo.seriesInstanceUID }] : [];
    return { studyUid: studyInstanceUID, series, images, shown, first, direction, fused };
  }

  // The next series of the active pane's study that no pane shows and that isn't all here.
  _nextSeries(panes) {
    const [lead] = panes;
    if (!lead) return null;
    const shown = new Set(panes.flatMap((pane) => [pane.selectedSeries, ...(pane._fusion && pane._fusion.overlay ? [pane._fusion.overlay.seriesInfo] : [])]).map((series) => series.seriesInstanceUID));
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
    for (const { timer } of this._rests.values()) clearTimeout(timer);
    this.seriesPanel.patientBox.close();
    if (DV.studyViews.rereading === this._rereading) DV.studyViews.rereading = () => null;
    if (DV.studyViews.headerVersion === this._headerVersion) DV.studyViews.headerVersion = () => "";
    this._positions.clear();
    $("#arrival-status").off("click keydown", this._onDetails);
    this.status.close();
    this._say($("#arrival-status"), null);
    $("#arrival-details, #load-announced").text("");
    $("#arrival-details").prop("hidden", true);
    this._states.clear();
    this._waiting.clear();
    this._failed.clear();
  }
}

// What other files use.
Object.assign(DV, { StudyArrival, arrivalText, missingText });
if (typeof module !== "undefined" && module.exports) module.exports = { StudyArrival, arrivalText, missingText };
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
