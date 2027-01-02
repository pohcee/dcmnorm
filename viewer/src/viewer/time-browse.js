/**
 * time-browse.js - moving through the time points of a scan in one pane (docs/viewer.md "Scans over time"). `controller.time` is
 * one PaneTime for each pane, and the bar at the pane's foot (.time-bar, below the image and never over it) is its control.
 *
 * The state is the pane's selected image, as in any stack: the time point and the slice are where that image is in the
 * TimeScan (time-points.js). In MPR and 3D it is the image that the stack shows when the reader leaves them.
 *
 *   scan                 the TimeScan of the pane's series, or null: none, the tool is off (config tools.hide "time"), or a grid of
 *                        tiles is shown (all images, in the series' order)
 *   place()              {t, k} of the selected image, or null
 *   step(delta)          to an earlier or later time point, the slice stays; stops playing -> whether it moved or stopped
 *   stepSlice(delta)     to another slice at this time point -> whether it moved
 *   goTo(t, k)           both; a slice that was not taken at that time is the nearest that was
 *   edge(last)           the first or last slice at this time point
 *   steps                whether the wheel, the arrows and the cine go by slice and time (never in MPR and 3D)
 *   plays                whether the cine is this one (one slice, plane or volume through time); a cine of one image's frames stays its own
 *   playsPlanes          whether it plays now, in MPR or 3D
 *   volumes              the volumes that are held for that (time-volumes.js)
 *   play() / hold()      start it; stop it at the time point that is on the screen
 *   heldWindow(selected) the window that the other time points of the shown slice are drawn with: one for all, or what
 *                        changes from one to the next is the window and not the contrast
 *   volumeSlices(series) [{sop, frame}] of the time point that MPR and 3D show of the series, or null: the series is one volume,
 *                        or the source can't make a volume of some of its images (then `fixed` is true)
 *   savedPoint(), takeSavedPoint(point): the time point in a saved view of MPR or 3D
 *   update()             paints the bar
 *   curve                the chart of a region's values over time (time-curve.js)
 */
(function (DV) {
"use strict";
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
const RATE = 5; // time points a second
const BUFFERING_MS = 500; // a wait for the next volume that is said
const ONE_BEAT = 2; // s: a scan of one heartbeat plays at its own rate

class PaneTime {
  constructor(controller) {
    this.controller = controller;
    this.held = null; // {scan, k, center, width}
    this.played = null; // {t, k}: the last one of the running cine that is on the screen
    this.el = controller.$root.find(".time-bar")[0] || null;
    if (this.el) this._wire();
    this.volumes = DV.TimeVolumes ? new DV.TimeVolumes(this) : null;
    this.curve = this.el && DV.TimeCurve ? new DV.TimeCurve(this, this.el) : null;
  }

  get scan() {
    const c = this.controller;
    if (c.destroyed || !c.selectedSeries || !c.studyEntry || !DV.timeScanOf || (DV.viewerConfig && DV.viewerConfig.toolOff("time"))) return null;
    if (c.tileMode && c.tileMode.active) return null;
    return DV.timeScanOf(c.studyEntry, c.selectedSeries);
  }

  get _inPlanes() {
    const mpr = this.controller.mprController;
    return !!mpr && (mpr.active || !!mpr.buildingVolume);
  }

  get steps() {
    return !!this.scan && !this._inPlanes;
  }

  get plays() {
    if (this._inPlanes) return !!this.scan && !!this.volumes && !this.fixed && this.controller.mprController._sourceCanLoadVolume();
    return this.steps && !(this.scan.slices === 1 && !this.scan.isAcross && DV.getSeriesImageInstances(this.controller.selectedSeries).length === 1);
  }

  get playsPlanes() {
    return !!this.controller.playbackTimer && this._inPlanes;
  }

  // Whether MPR and 3D are of one time point, whichever is chosen: what the source makes of the whole series.
  get fixed() {
    const scan = this.scan;
    return !!scan && this._inPlanes && !scan.isAcross && !this.controller.sourceCan("mprVolumeSlices");
  }

  volumeSlices(series) {
    const c = this.controller;
    if (!series || series !== c.selectedSeries || !c.sourceCan("mprVolumeSlices")) return null;
    const scan = this.scan;
    const at = scan && !scan.isAcross ? this.place(scan) : null;
    if (!at) return null;
    return this._slicesAt(scan, at.t);
  }

  _slicesAt(scan, t) {
    if (!this._slices || this._slices.scan !== scan) this._slices = { scan, lists: [] };
    const { lists } = this._slices;
    if (!lists[t]) {
      lists[t] = [];
      for (let k = 0; k < scan.slices; k += 1) {
        const image = scan.image(t, k);
        if (image) lists[t].push({ sop: image.sop, frame: image.frame });
      }
    }
    return lists[t];
  }

  // What the volume of a time point is made of: {series, slices}, slices null for all images of the series.
  volumeAt(t) {
    const { scan } = this;
    const { series } = scan.image(t, scan.nearest(t, 0));
    return { series, slices: scan.isAcross ? series.volumeSlices || null : this._slicesAt(scan, t) };
  }

  // For a saved view of MPR or 3D: an image of the time point that it shows, {sop, frame?} (from 1), or null: the series is one volume.
  savedPoint() {
    const slices = this.volumeSlices(this.controller.selectedSeries);
    if (!slices) return null;
    const [{ sop, frame }] = slices;
    return { sop, ...(slices.some((s) => s.frame > 0) ? { frame: frame + 1 } : {}) };
  }

  // Before the pane goes into MPR or 3D: that one is chosen, where the series still has it.
  takeSavedPoint({ sop, frame = 1 }) {
    const { scan, controller: c } = this;
    const at = scan && scan.at(sop, frame - 1);
    if (!at || at.t === (this.place(scan) || {}).t) return;
    const image = scan.image(at.t, at.k);
    if (image.series !== c.selectedSeries) return;
    c.selectedSeriesImageIndex = image.imageIndex;
    c.selectedFrameIndex = image.frame;
  }

  place(scan = this.scan) {
    const selected = scan && this.controller.getSelectedImageInstance();
    return selected ? scan.at(selected.sopInstanceUID, this.controller.selectedFrameIndex || 0) : null;
  }

  step(delta) {
    const scan = this.scan;
    const at = this.place(scan);
    if (!at || this.fixed) return false;
    // Also at the first and the last one: whoever steps while it plays wants it to stop.
    const played = !!this.controller.playbackTimer;
    if (played) this.controller.stopMultiframePlayback();
    const next = at.t + delta;
    if (next < 0 || next >= scan.points.length) return played;
    this.goTo(next, at.k);
    return true;
  }

  // While one slice plays, the next one plays on.
  stepSlice(delta) {
    const scan = this.scan;
    const at = this.place(scan);
    if (!at) return false;
    for (let k = at.k + delta; k >= 0 && k < scan.slices; k += Math.sign(delta)) {
      if (!scan.image(at.t, k)) continue;
      this.goTo(at.t, k);
      return true;
    }
    return false;
  }

  edge(last) {
    const scan = this.scan;
    const at = this.place(scan);
    if (!at) return false;
    const k = scan.nearest(at.t, last ? scan.slices - 1 : 0);
    if (k === at.k) return false;
    this.goTo(at.t, k);
    return true;
  }

  goTo(point, slice) {
    const c = this.controller;
    const scan = this.scan;
    const at = this.place(scan);
    if (!at || (at.t === point && at.k === slice)) return Promise.resolve();
    const image = scan.image(point, slice) || scan.image(point, scan.nearest(point, slice));
    if (!image) return Promise.resolve();
    const inPlanes = this._inPlanes;
    if (at.t !== point && !inPlanes) this._holdWindow(scan, at);
    const isOther = image.series !== c.selectedSeries;
    if (isOther) this._toSeries(image.series);
    c.selectedSeriesImageIndex = image.imageIndex;
    c.selectedFrameIndex = image.frame;
    if (inPlanes) {
      c.shownSopInstanceUID = image.sop; // more of the study comes: the pane stays at it (followShownImage)
      c.mprController.timePointChanged();
      if (isOther && !c.playbackTimer) c.onSelectionChanged();
      return Promise.resolve();
    }
    const drawn = c.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      c.setStatusText(error.message || t("Image navigation failed"));
    });
    if (isOther && !c.playbackTimer) c.onSelectionChanged();
    if (!c.playbackTimer) c.paintToolbar();
    return drawn;
  }

  // The time point is a series of its own: the pane goes on to it as it is, with its zoom, window and tool.
  _toSeries(series) {
    const c = this.controller;
    const from = c.selectedSeries;
    c._seriesSelectionCount = (c._seriesSelectionCount || 0) + 1;
    c.seriesIndex = c.studyEntry.seriesList.indexOf(series);
    c.selectedSeries = series;
    if (c._fusion) c._fusion.onBaseSeriesChanged();
    if (c.seriesWindowLevelOverride && c.seriesWindowLevelOverrideSeriesUid === from.seriesInstanceUID) c.seriesWindowLevelOverrideSeriesUid = series.seriesInstanceUID;
    // Its volume or stack is loaded ahead once the reader stays at it, not for each one that plays.
    c._freshSeriesSelection = !c.playbackTimer;
  }

  _holdWindow(scan, { k }) {
    const { currentWindowCenter: center, currentWindowWidth: width } = this.controller;
    if (this.held && this.held.scan === scan && this.held.k === k) return;
    this.held = center != null && width != null ? { scan, k, center, width } : null;
  }

  heldWindow(selected) {
    if (!this.held) return null;
    const { scan, k, center, width } = this.held;
    const at = scan.at(selected.sopInstanceUID, this.controller.selectedFrameIndex || 0);
    return at && at.k === k && scan === this.scan ? { center, width } : null;
  }

  // The reader asked for the images' own windows again.
  releaseWindow() {
    this.held = null;
  }

  // The rate it plays at unless the reader sets another.
  get rate() {
    const scan = this.scan;
    if (!scan) return null;
    const last = scan.points[scan.points.length - 1];
    if (last.percent !== null) return Math.min(30, Math.max(RATE, scan.points.length));
    return last.seconds > 0 && last.seconds < ONE_BEAT ? Math.min(30, Math.max(RATE, Math.round(scan.points.length / last.seconds))) : RATE;
  }

  // ViewportController.startMultiframePlayback: every time point is shown, however long it takes to load.
  play() {
    const c = this.controller;
    const fps = c.playbackFps || RATE;
    this.played = this.place();
    c.playbackClock = null;
    if (this.volumes) this.volumes.failed.clear();
    if (this._inPlanes) c.mprController._clearVolumeReloadBackoff();
    this._waitsSince = 0;
    c.playbackTimer = c.win.setInterval(() => {
      if (c.playbackRenderInFlight) return;
      if (this._inPlanes) return void this._stepPlanes();
      const scan = this.scan;
      const at = this.place(scan);
      if (!at || !this.plays) return void c.stopMultiframePlayback();
      let next = at.t;
      do next = (next + 1) % scan.points.length;
      while (next !== at.t && !scan.image(next, at.k));
      if (next === at.t) return;
      c.playbackRenderInFlight = true;
      this.goTo(next, at.k).finally(() => {
        c.playbackRenderInFlight = false;
        const selected = c.getSelectedImageInstance();
        if (selected && c._drawnKey === c._frameKey(selected, c.selectedFrameIndex)) this.played = this.place();
      });
    }, Math.max(16, Math.round(1000 / fps)));
    const selected = c.getSelectedImageInstance();
    return { study: selected.studyInstanceUID, series: selected.seriesInstanceUID, sop: selected.sopInstanceUID, fps, clock: false, buffering: false };
  }

  // A tick in MPR and 3D: the next time point once its volume is there, or else it is waited for. The reader turns and moves the
  // view meanwhile.
  _stepPlanes() {
    const { controller: c, volumes } = this;
    const mpr = c.mprController;
    const scan = this.scan;
    const at = this.place(scan);
    if (!at || !this.plays) return void c.stopMultiframePlayback();
    if (mpr.buildingVolume) return;
    if (!mpr.gpuMode) {
      // The pane loads its volume again itself once a lost context is back.
      if (volumes.isLost || mpr.needsVolume()) return void this._waits();
      c.stopMultiframePlayback();
      return void c.setStatusText(t("{point} could not be loaded", { point: `${at.t + 1}/${scan.points.length}` }));
    }
    const state = mpr.timePointState();
    if (state === "loading") {
      mpr._reloadSelectedVolume(); // does nothing while it is on its way
      return void this._waits();
    }
    if (state === "failed") volumes.passOver(at.t);
    else this.played = at;
    let next = at.t;
    do next = (next + 1) % scan.points.length;
    while (next !== at.t && volumes.failed.has(next));
    if (next === at.t) {
      c.stopMultiframePlayback();
      return void c.setStatusText(t("The other time points could not be loaded"));
    }
    volumes.fill();
    if (volumes.canHold && !volumes.isReady(next)) return void this._waits();
    this._waitsSince = 0;
    c._showBuffering(false);
    this.goTo(next, at.k);
    volumes.fill(); // the one that was passed may make room
  }

  _waits() {
    const now = performance.now();
    this._waitsSince = this._waitsSince || now;
    if (now - this._waitsSince > BUFFERING_MS) this.controller._showBuffering(true);
  }

  // The pane leaves MPR and 3D, or closes.
  leavePlanes() {
    if (this.playsPlanes) this.controller.stopMultiframePlayback();
    if (this.volumes) this.volumes.release();
  }

  hold() {
    const { played } = this;
    const inPlanes = this._inPlanes;
    this.controller.stopMultiframePlayback();
    if (played && !inPlanes) this.goTo(played.t, played.k);
  }

  // ViewportController.stopMultiframePlayback: it stopped at a series that was only passed until now.
  stopped() {
    const c = this.controller;
    if (!this.played) return;
    this.played = null;
    const scan = this.scan;
    if (!scan || !scan.isAcross) return;
    c.onSelectionChanged();
    c.paintToolbar();
  }

  // "Phase" for the phases of a heartbeat, else "Time".
  word(scan) {
    return scan.points[0].percent !== null ? t("Phase") : t("Time");
  }

  // "3/30 · 12.4 s"
  text(scan, point) {
    const { label } = scan.points[point];
    return `${point + 1}/${scan.points.length}${label ? ` · ${label}` : ""}`;
  }

  // The image line's part: "Slice 5/20 · Time 3/30", or null where the image has no place in time.
  imageLine() {
    const scan = this.scan;
    const at = this.place(scan);
    if (!at) return null;
    const time = this.pointLine();
    return scan.slices > 1 ? `${t("Slice {index}/{count}", { index: at.k + 1, count: scan.slices })} · ${time}` : time;
  }

  // An MPR or 3D pane's image line: "Time 3/30" once that is what it shows.
  planeLine() {
    return this._inPlanes && !this.fixed && this.scan && this.controller.mprController.timePointState() === "shown" ? this.pointLine() : "";
  }

  // "Time 3/30"
  pointLine() {
    const scan = this.scan;
    const at = this.place(scan);
    return at ? `${this.word(scan)} ${at.t + 1}/${scan.points.length}` : "";
  }

  // ---- The bar ----

  _wire() {
    const { el } = this;
    const on = (selector, type, act) => el.querySelector(selector).addEventListener(type, act);
    this.range = el.querySelector(".time-range");
    this.playButton = el.querySelector(".time-play");
    this.previous = el.querySelector(".time-previous");
    this.next = el.querySelector(".time-next");
    on(".time-play", "click", () => this.controller.toggleMultiframePlayback());
    on(".time-previous", "click", () => this.step(-1));
    on(".time-next", "click", () => this.step(1));
    on(".time-range", "input", () => {
      const at = this.place();
      if (!at) return;
      if (this.controller.playbackTimer) this.controller.stopMultiframePlayback();
      this.goTo(Number(this.range.value) - 1, at.k);
    });
    // The arrow keys are the pane's again once the slider is let go: Up and Down go through the slices.
    on(".time-range", "pointerup", () => this.range.blur());
    el.addEventListener("wheel", (event) => {
      if (!event.deltaY) return;
      event.preventDefault();
      this.step(event.deltaY > 0 ? 1 : -1);
    }, { passive: false });
  }

  update() {
    if (!this.el) return;
    const scan = this.scan;
    const at = this.place(scan);
    if (this.el.hidden !== !at) this.el.hidden = !at;
    if (this.curve) this.curve.update();
    if (!at) return;
    const count = scan.points.length;
    const word = this.word(scan);
    const playing = !!this.controller.playbackTimer;
    this.el.querySelector(".time-word").textContent = word;
    const { fixed } = this;
    const state = this._inPlanes && !fixed ? this.controller.mprController.timePointState() : "shown";
    const text = fixed ? t("MPR and 3D show the first time point")
      : state === "loading" ? t("Loading {point}\u2026", { point: `${at.t + 1}/${count}` })
        : state === "failed" ? t("{point} could not be loaded", { point: `${at.t + 1}/${count}` }) : this.text(scan, at.t);
    this.el.querySelector(".time-text").textContent = text;
    this.range.disabled = fixed;
    this.range.max = String(count);
    this.range.value = String(at.t + 1);
    this.range.style.setProperty("--done", `${(100 * at.t) / (count - 1)}%`);
    this.range.setAttribute("aria-label", word);
    this.range.setAttribute("aria-valuetext", this.text(scan, at.t));
    this.previous.disabled = fixed || (!playing && at.t === 0); // while it plays either one stops it
    this.next.disabled = fixed || (!playing && at.t === count - 1);
    this.playButton.hidden = (this._inPlanes && !this.plays) || (!!DV.viewerConfig && DV.viewerConfig.toolOff("cine"));
    const title = playing ? t("Stop") : scan.slices > 1 && !this._inPlanes ? t("Play this slice through time") : t("Play through time");
    this.playButton.title = title;
    this.playButton.setAttribute("aria-label", title);
    this.playButton.setAttribute("aria-pressed", String(playing));
    this.playButton.firstElementChild.className = `glyphicon glyphicon-${playing ? "stop" : "play"}`;
  }
}

Object.assign(DV, { PaneTime });
})((globalThis.DV = globalThis.DV || {}));
