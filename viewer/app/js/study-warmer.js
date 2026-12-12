/**
 * Study warmer (#680, #861) - prepares studies the user is likely to open next in THIS browser's cache
 * (the OPFS pools in js/cache-manager.js), so the viewer opens them from local disk instead of the
 * render-server. Design: docs/multi-monitor-viewer.md, "Prefetch into the browser cache" and "As built (#861, #1019)".
 *
 * A warm is headless (a StudyStore in headless mode, js/viewer/study-store.js - no panes, nothing
 * kept in memory, the store is dropped after each study) and writes the same cache keys the
 * viewer reads. It follows the hanging protocol the viewer will pick (js/viewer/hanging-protocol.js,
 * selectProtocol, and fitToStation over a reading station's viewer sections, #1030): thumbnails, then LOSSLESS textures of
 * (1) the current study's pane series in pane order, (2) the relevant prior's pane series when the
 * protocol has a prior pane, (3) every other diagnostic series of the current study by rank, (4) the
 * same for the prior. FOR PROCESSING series are never warmed (#1019). Lossy frames only where no
 * lossless texture can be had (GPU textures off, an overlay plane / JPEG-Baseline color image, or the
 * server refused it); a PDF-only pane series warms its PDF. One study at a time (current + prior,
 * then the next), lowest render-server priority ("background"), at most 4 texture requests at once,
 * stopping between any two tasks when told to, and stopping (never evicting) once the shared content
 * budget is 90% full. A texture already in OPFS is never fetched again, so a re-warm is cheap.
 *
 * Who warms (one cache writer at a time - see SBCacheCoordination in js/cache-manager.js):
 * - the worklist (SBWorklistWarm below), only while no viewer page holds "sb-viewer-active" and
 *   while it holds "sb-cache-warmer". When a viewer is open it posts its list on "sb-cache" instead,
 *   and hands the next studies to a viewer replacing it in the same tab through sessionStorage
 *   (written on pagehide only, so a reading-station window never gets a stale copy);
 * - a viewer page (SBViewerWarm below) warms lists it receives once its own queues are idle.
 *
 * Lossless eligibility: a volume (MprController.isSeriesEligible, js/viewer/mpr-controller.js) and the
 * overlay / color-passthrough checks of the frame-stack and single-frame tiers
 * (js/viewer/lossless-eligibility.js, #861) are loaded on the worklist too, so it warms the same
 * textures a viewer page would. Without them (a stale cached page) a non-volume series is warmed lossy.
 */

const SB_WARM_DEFAULTS = Object.freeze({
  // rdWarmTop's list (the reading list's prefetch.warmTop, which it caps at 20).
  listCap: 20,
  // Explicitly requested studies (the row after the one being opened) kept ahead of the list, most recent first.
  explicitCap: 3,
  // A warmed study is looked at again after this long (a list refresh, an open): whatever was
  // evicted meanwhile is fetched again, what is still there costs an IndexedDB lookup.
  rewarmAfterMs: 10 * 60 * 1000,
  // Warming fills the shared content budget up to this fraction and stops there.
  budgetFraction: 0.9,
  priority: "background",
  // Texture requests at once on the worklist (a viewer page warms with 1, never competing with its
  // open study). Bounded because render-server holds a texture in memory while it builds it (#855).
  losslessConcurrency: 4,
  idlePollMs: 1000,
  lockRetryMs: 5000,
  viewerRetryMs: 30000,
  stationTimeoutMs: 2000,
  handOffKey: "sb-cache-warm-handoff",
  handOffMaxAgeMs: 2 * 60 * 1000,
});

// Panes per layout (ViewportGrid.PANE_COUNT_BY_LAYOUT; that class is not loaded on the worklist).
const SB_WARM_PANES_BY_LAYOUT = Object.freeze({ "1x1": 1, "1x2": 2, "1x3": 3, "1x4": 4, "2x2": 4, "3x3": 9 });
// SBReadingStation.MAX_STATION_PANES.

// ---- Pure planning (test/study-warmer.test.js) ----

// The lossy units the viewer prefetches first around image 0 of a series it covers losslessly
// (StudyStore._prefetchWindow with the selection at the start): the first PREFETCH_WINDOW_FRAMES+1
// frames of a lone multiframe instance, else the first PREFETCH_WINDOW_IMAGES+1 images.
function sbWarmLossyWindow(images, helpers, windowImages, windowFrames) {
  if (images.length === 0) return [];
  if (images.length === 1) {
    const frames = helpers.getFrameCountForInstance(images[0]);
    const units = [];
    for (let f = 0; f <= Math.min(frames - 1, windowFrames); f++) units.push({ imageIndex: 0, frameIndex: f });
    return units;
  }
  const units = [];
  for (let i = 0; i <= Math.min(images.length - 1, windowImages); i++) units.push({ imageIndex: i, frameIndex: 0 });
  return units;
}

// hanging-protocol.js is plain globals on the pages (loaded before this file) and a module in node.
// Without it (a stale cached page) null: warm in list order, a worse guess, never a failure.
function sbWarmHanging() {
  if (typeof planHanging === "function" && typeof selectProtocol === "function") {
    return { classifySeries, isForProcessing: typeof hpIsForProcessing === "function" ? hpIsForProcessing : null, rankDiagnosticSeries, selectProtocol, studySummary, fitToStation: typeof fitToStation === "function" ? fitToStation : null, selectPrior, planHanging };
  }
  if (typeof require === "function") return require("./viewer/hanging-protocol.js");
  return null;
}

function sbWarmRankSeries(list) {
  const hanging = sbWarmHanging();
  return hanging ? hanging.rankDiagnosticSeries(list) : list.map((_, index) => index);
}

function sbWarmIsForProcessing(series) {
  const hanging = sbWarmHanging();
  return !!(hanging && hanging.isForProcessing && hanging.isForProcessing(series));
}

// The protocol as the viewer hangs it and planHanging's options for it (#1030: fitToStation over the viewer sections,
// docs/hanging-screens.md section 4). station: { sections } (the primary + secondary viewer sections) when this browser is a
// reading station (the viewer opens in its primary window), else null = one window.
// -> { protocol, paneCount, priorsLast, hasPriorPane }
function sbWarmEffectiveProtocol(protocol, station, hanging) {
  const sectionCount = station && station.sections > 0 ? station.sections : 1;
  // A hanging-protocol.js from before #1030 (a stale cached page): the protocol as it is, in its own layout.
  const fitted = hanging && typeof hanging.fitToStation === "function" ? hanging.fitToStation({ protocol, sectionCount }).protocol : protocol;
  const paneCount = hanging && typeof hanging.fitToStation === "function" ? fitted.panes.length : SB_WARM_PANES_BY_LAYOUT[protocol.layout] || 1;
  return { protocol: fitted, paneCount, priorsLast: false, hasPriorPane: fitted.panes.some((pane) => pane.study === "prior") };
}

// planHanging's assignments -> the series each study shows, in pane order, each once. Panes whose selector matched come
// first (#1030): a mammogram on one window has its prior row first, and without a prior that row shows fallback series.
function sbWarmPaneSeries(assignments) {
  const panes = { current: [], prior: [] };
  const list = assignments || [];
  for (const assignment of [...list.filter((a) => a && a.matched), ...list.filter((a) => !(a && a.matched))]) {
    if (!assignment || assignment.empty || assignment.pending || !Number.isInteger(assignment.seriesIndex)) continue;
    const list = assignment.study === "prior" ? panes.prior : panes.current;
    if (!list.includes(assignment.seriesIndex)) list.push(assignment.seriesIndex);
  }
  return panes;
}

// Every series with a thumbnail, FOR PROCESSING ones left out (#1019).
function sbWarmThumbnailIndexes(seriesList) {
  const out = [];
  (seriesList || []).forEach((seriesInfo, seriesIndex) => {
    if (seriesInfo && seriesInfo.representative && !sbWarmIsForProcessing(seriesInfo)) out.push(seriesIndex);
  });
  return out;
}

// What warming a study does:
//   { thumbnails: [{ study, seriesIndex }...],
//     series: [{ study: "current" | "prior", seriesIndex, pane, mode: "lossless" | "lossy" | "pdf", lossy: [{imageIndex, frameIndex}] }] }
// input: { current: seriesList, prior: seriesList | null, panes: sbWarmPaneSeries() | null (null: pane 0 is the
// first ranked series), gpu: resolveGpuRenderMode(), losslessKnown(seriesInfo): whether this page can tell which
// lossless texture the viewer would use, helpers }. Order: current panes, prior panes, the current study's other
// diagnostic series by rank, then the prior's. A series' lossy units are also its fallback when no lossless lands.
function planStudyWarm(input) {
  const helpers = input.helpers;
  const windowImages = input.windowImages != null ? input.windowImages : 12;
  const windowFrames = input.windowFrames != null ? input.windowFrames : 24;
  const hanging = sbWarmHanging();
  const lists = { current: input.current || [], prior: input.prior || [] };
  const plan = { thumbnails: [], series: [] };
  for (const study of ["current", "prior"]) {
    for (const seriesIndex of sbWarmThumbnailIndexes(lists[study])) plan.thumbnails.push({ study, seriesIndex });
  }
  const ranked = { current: sbWarmRankSeries(lists.current), prior: sbWarmRankSeries(lists.prior) };
  const panes = input.panes || { current: ranked.current.slice(0, 1), prior: [] };
  const seen = new Set();
  const add = (study, seriesIndex, pane) => {
    const seriesInfo = lists[study][seriesIndex];
    const key = `${study}:${seriesIndex}`;
    if (!seriesInfo || seen.has(key) || sbWarmIsForProcessing(seriesInfo)) return;
    seen.add(key);
    const images = helpers.getSeriesImageInstances(seriesInfo);
    if (images.length > 0) {
      const lossless = !!input.gpu && !!input.losslessKnown(seriesInfo);
      plan.series.push({ study, seriesIndex, pane, mode: lossless ? "lossless" : "lossy", lossy: sbWarmLossyWindow(images, helpers, windowImages, windowFrames) });
    } else if (pane && helpers.getSeriesPdfInstances(seriesInfo).length > 0) {
      plan.series.push({ study, seriesIndex, pane, mode: "pdf", lossy: [] });
    }
  };
  panes.current.forEach((index) => add("current", index, true));
  if (lists.prior.length) panes.prior.forEach((index) => add("prior", index, true));
  for (const study of ["current", "prior"]) {
    for (const index of ranked[study]) {
      // Diagnostic only: no scouts, dose sheets, SC, KOS/PR/SR/PDF (#860).
      if (hanging && !hanging.classifySeries(lists[study][index]).diagnostic) continue;
      add(study, index, false);
    }
  }
  return plan;
}

// Which studies to warm, in order: explicitly requested studies (most recent first), then the
// reading list (list order), each capped. A warmed study is skipped for rewarmAfterMs, then looked
// at again (it may have been evicted); an excluded one (the study a viewer has open) never.
class StudyWarmQueue {
  constructor({ listCap = SB_WARM_DEFAULTS.listCap, explicitCap = SB_WARM_DEFAULTS.explicitCap, rewarmAfterMs = SB_WARM_DEFAULTS.rewarmAfterMs, now = () => Date.now(), exclude = [] } = {}) {
    this.listCap = listCap;
    this.explicitCap = explicitCap;
    this.rewarmAfterMs = rewarmAfterMs;
    this.now = now;
    this.explicit = [];
    this.list = [];
    this.excluded = new Set(exclude.filter(Boolean));
    this.done = new Map(); // studyUid -> when it was last warmed (or failed)
  }

  isDone(uid) {
    if (this.excluded.has(uid)) return true;
    const at = this.done.get(uid);
    return at != null && this.now() - at < this.rewarmAfterMs;
  }

  // An explicit request - the row after the one being opened - goes to the front. A hover requests nothing (#1484).
  request(uid) {
    if (!uid || this.isDone(uid)) return;
    this.explicit = [uid, ...this.explicit.filter((u) => u !== uid)].slice(0, this.explicitCap);
  }

  // Replaces the list part (rdWarmTop's top unread rows, or a list another page posted).
  setList(uids) {
    const seen = new Set();
    this.list = [];
    for (const uid of uids || []) {
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      this.list.push(uid);
      if (this.list.length >= this.listCap) break;
    }
  }

  pending() {
    const out = [];
    for (const uid of [...this.explicit, ...this.list]) {
      if (!this.isDone(uid) && !out.includes(uid)) out.push(uid);
    }
    return out;
  }

  next() {
    return this.pending()[0] || null;
  }

  markDone(uid) {
    this.done.set(uid, this.now());
    this.explicit = this.explicit.filter((u) => u !== uid);
  }

  // Warm it again at the next chance (it left the cache).
  forget(uid) {
    this.done.delete(uid);
  }
}

// ---- Runner ----

class StudyWarmer {
  // options:
  //   mode: "worklist" (stops while a viewer is open, hands its list to it) | "viewer" (waits for
  //     isIdle() before every task)
  //   coordination: SBCacheCoordination; budget: contentCacheBudget (optional)
  //   getSocket: async () => a connected RenderSocket, or the viewer's StudySource over one (#1511)
  //   createStore: (socket) => a headless StudyStore over it
  //   gpu: bool; losslessKnown(seriesInfo); helpers: {getSeriesImageInstances, getSeriesPdfInstances,
  //     getFrameCountForInstance}
  //   isIdle: () => bool (viewer mode); concurrency: lanes for thumbnail/lossy tasks;
  //     losslessConcurrency: texture requests at once (default 1)
  //   getProtocols: async () => the org and personal hanging protocols (default none: the built-ins)
  //   getStation: async () => { sections } (viewer sections) when the viewer opens on a reading
  //     station, else null
  //   isLosslessCached: async (cacheKey) => whether that texture is in OPFS already
  //   onState(uid, "warming" | "ready" | null); exclude: study UIDs never to warm
  //   listCap, explicitCap, rewarmAfterMs, now: StudyWarmQueue's
  constructor(options) {
    this.options = { concurrency: 1, losslessConcurrency: 1, ...options };
    this.mode = options.mode || "worklist";
    this.queue = new StudyWarmQueue({
      listCap: options.listCap, explicitCap: options.explicitCap, rewarmAfterMs: options.rewarmAfterMs, now: options.now, exclude: options.exclude || [],
    });
    // Texture keys the server refused for good (a store's losslessUnavailableKeys) - a later warm with a
    // new store goes straight to the fallback tier instead of asking again.
    this.unavailableKeys = new Set();
    this.running = false;
    this.abortController = new AbortController();
    this.stopReason = null;
    this.retryTimer = null;
    this.postedToViewer = new Set();
  }

  request(uid) {
    this.queue.request(uid);
    this.schedule();
  }

  setList(uids) {
    this.queue.setList(uids);
    this.schedule();
  }

  // Stops at the next check and for good (page going away).
  abort() {
    this.abortController.abort();
    clearTimeout(this.retryTimer);
  }

  schedule(delayMs = 0) {
    if (this.abortController.signal.aborted) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.pump().catch((error) => console.warn("[study-warmer] warm failed", error && error.message ? error.message : error));
    }, delayMs);
  }

  async pump() {
    if (this.running || this.abortController.signal.aborted || !this.queue.next()) return;
    this.running = true;
    try {
      if (this.mode === "worklist" && (await this.options.coordination.isViewerActive())) {
        this._handToViewer();
        return;
      }
      const ran = await this.options.coordination.withWarmerLock(() => this._runLocked());
      // Another page warms right now: try again shortly (it may be a viewer that just closed).
      if (!ran) {
        if (this.options.coordination.supported) this.schedule(SB_WARM_DEFAULTS.lockRetryMs);
        return;
      }
      if (this.stopReason === "viewer") this._handToViewer();
    } finally {
      this.running = false;
    }
  }

  // A viewer is open: it is the writer now. Send it what is left (once per study) and look again
  // later - when the viewer closes, the rest is warmed here (OPFS hits for whatever it did).
  _handToViewer() {
    const pending = this.queue.pending();
    const fresh = pending.filter((uid) => !this.postedToViewer.has(uid));
    if (fresh.length > 0) {
      this.options.coordination.postWarm(pending);
      for (const uid of pending) this.postedToViewer.add(uid);
    }
    if (pending.length > 0) this.schedule(SB_WARM_DEFAULTS.viewerRetryMs);
  }

  async _runLocked() {
    this.stopReason = null;
    for (;;) {
      const uid = this.queue.next();
      if (!uid) return;
      const outcome = await this.warmStudy(uid);
      if (outcome === "stopped") return;
      // done, partial or failed: not again until rewarmAfterMs (a list refresh after that looks again).
      this.queue.markDone(uid);
    }
  }

  // Asked before every task. Sets stopReason when it says no.
  async shouldContinue() {
    const { coordination, budget, isIdle } = this.options;
    const signal = this.abortController.signal;
    if (signal.aborted) return this._stop("aborted");
    if (this.mode === "worklist" && (await coordination.isViewerActive())) return this._stop("viewer");
    if (budget && !(await budget.hasHeadroom(SB_WARM_DEFAULTS.budgetFraction))) return this._stop("full");
    if (this.mode === "viewer" && typeof isIdle === "function") {
      while (!isIdle()) {
        await new Promise((resolve) => setTimeout(resolve, SB_WARM_DEFAULTS.idlePollMs));
        if (signal.aborted) return this._stop("aborted");
      }
    }
    return true;
  }

  _stop(reason) {
    this.stopReason = reason;
    return false;
  }

  _setState(uid, state) {
    if (typeof this.options.onState === "function") {
      try {
        this.options.onState(uid, state);
      } catch (error) {
        console.warn("[study-warmer] state observer failed", error);
      }
    }
  }

  // "done" (every planned series lossless or known impossible) | "partial" | "failed" | "stopped"
  // (stopReason says why; the study stays queued).
  async warmStudy(uid) {
    const opts = this.options;
    if (!(await this.shouldContinue())) return "stopped";
    let store;
    let entry;
    this._setState(uid, "warming");
    try {
      const socket = await opts.getSocket();
      store = opts.createStore(socket);
      entry = await store.getOrLoadStudy(uid);
    } catch (error) {
      console.warn(`[study-warmer] could not load ${uid}`, error && error.message ? error.message : error);
      this._setState(uid, null);
      return "failed";
    }
    const stopped = () => {
      this._setState(uid, null);
      return "stopped";
    };
    const lanes = Math.max(1, opts.concurrency || 1);
    const drain = (concurrency) => store.drainHeadless({ concurrency, shouldContinue: () => this.shouldContinue() });
    const studies = { current: entry, prior: null };
    const thumbnails = (study) => {
      const list = studies[study].seriesList;
      for (const seriesIndex of sbWarmThumbnailIndexes(list)) store.loadThumbnail(studies[study], list[seriesIndex]).catch(() => {});
    };

    // What the viewer sees first: its thumbnails.
    thumbnails("current");
    if (!(await drain(lanes))) return stopped();

    // The panes the viewer will hang, and the prior when one of them shows it.
    const hanging = sbWarmHanging();
    let panes = null;
    if (hanging) {
      const summary = hanging.studySummary(entry);
      const [protocols, station] = await Promise.all([this._protocols(), this._station()]);
      const effective = sbWarmEffectiveProtocol(hanging.selectProtocol(summary, protocols), station, hanging);
      if (effective.hasPriorPane) {
        if (!(await this.shouldContinue())) return stopped();
        studies.prior = await this._loadPrior(store, entry, summary, hanging);
      }
      panes = sbWarmPaneSeries(hanging.planHanging({
        protocol: effective.protocol,
        current: { studyUid: entry.studyInstanceUID, seriesList: entry.seriesList },
        prior: studies.prior ? { studyUid: studies.prior.studyInstanceUID, seriesList: studies.prior.seriesList } : null,
        paneCount: effective.paneCount,
        priorsLast: effective.priorsLast,
      }));
    }
    if (studies.prior) {
      thumbnails("prior");
      if (!(await drain(lanes))) return stopped();
    }

    const plan = planStudyWarm({
      current: entry.seriesList, prior: studies.prior ? studies.prior.seriesList : null, panes, gpu: opts.gpu, losslessKnown: opts.losslessKnown, helpers: opts.helpers,
    });
    let complete = true;
    for (const step of plan.series) {
      const studyEntry = studies[step.study];
      const seriesInfo = studyEntry.seriesList[step.seriesIndex];
      let lossy = step.mode === "lossy";
      if (step.mode === "lossless") {
        const result = await this._warmLossless(store, studyEntry, seriesInfo, step.seriesIndex, drain);
        if (result.stopped) return stopped();
        if (!result.complete) complete = false;
        // Nothing lossless landed (refused, failed, or no instance can be a texture): the viewer shows lossy frames.
        lossy = !result.covered;
      } else if (step.mode === "pdf") {
        store._pushPdfTask(studyEntry, opts.helpers.getSeriesPdfInstances(seriesInfo)[0], step.seriesIndex, 0);
      }
      if (lossy) {
        const images = opts.helpers.getSeriesImageInstances(seriesInfo);
        for (const unit of step.lossy) store._pushImageTask(studyEntry, images[unit.imageIndex], step.seriesIndex, unit.imageIndex, unit.frameIndex);
      }
      if (!(await drain(lanes))) return stopped();
    }

    this._setState(uid, complete ? "ready" : null);
    return complete ? "done" : "partial";
  }

  // One series' lossless textures: skips what OPFS already holds and what the server refused before, then fetches the
  // rest on losslessConcurrency lanes. -> { stopped, covered (some texture of it is cached now), complete (every texture
  // the viewer would ask for is cached or can never be had) }.
  async _warmLossless(store, entry, seriesInfo, seriesIndex, drain) {
    const opts = this.options;
    const unavailable = this.unavailableKeys;
    const volumeKey = sbWarmKey("volume", entry, seriesInfo);
    const stackKey = sbWarmKey("series", entry, seriesInfo);
    // The tiers the store itself moves a refused series to (markVolumeUnsupported / markStackUnsupported).
    if (volumeKey && unavailable.has(volumeKey)) seriesInfo.parallelStack = false;
    if (stackKey && unavailable.has(stackKey)) seriesInfo.stackEligible = false;
    const doneBefore = new Set(store.losslessDoneKeys);
    store.enqueueSeriesForLosslessPrefetch(entry, seriesInfo, seriesIndex);
    const planned = (store.losslessQueue || []).map((task) => task.cacheKey);

    // An instance stack refused before (too large for one texture): its frames one by one, as the store does on that error.
    for (const task of sbWarmTakeLosslessTasks(store, (task) => unavailable.has(task.cacheKey))) {
      store.losslessUnavailableKeys.add(task.cacheKey);
      if (task.type === "stack-instance" && typeof store._enqueuePerFrameLosslessFallbackForInstance === "function") {
        store._enqueuePerFrameLosslessFallbackForInstance(entry, seriesInfo, seriesIndex, task.imageIndex, task.instanceInfo);
      }
    }
    // Already hot: never fetched (or read) again.
    if (typeof opts.isLosslessCached === "function") {
      const queued = (store.losslessQueue || []).slice();
      const cached = await Promise.all(queued.map((task) => Promise.resolve(opts.isLosslessCached(task.cacheKey)).catch(() => false)));
      const hot = new Set(queued.filter((_, i) => cached[i]).map((task) => task.cacheKey));
      for (const task of sbWarmTakeLosslessTasks(store, (t) => hot.has(t.cacheKey))) store.losslessDoneKeys.add(task.cacheKey);
    }
    if ((store.losslessQueue || []).length > 0 && !(await this._drainLossless(store, Math.max(1, opts.losslessConcurrency || 1)))) return { stopped: true };
    for (const key of store.losslessUnavailableKeys) unavailable.add(key);
    const covered = [...store.losslessDoneKeys].some((key) => !doneBefore.has(key));
    const complete = planned.every((key) => store.losslessDoneKeys.has(key) || store.losslessUnavailableKeys.has(key));
    return { stopped: false, covered, complete };
  }

  // Lossless tasks on up to `lanes` lanes, kept full while the queue grows. drainHeadless's own lanes
  // end when they find the queue empty, so when one stack task fails over to per-frame textures (an
  // oversized tomo stack: ~90 frames) only the lane that ran it would be left. Here each lane is a
  // one-lane drain, and before every task a lane tops the pool up again. -> false when told to stop.
  _drainLossless(store, lanes) {
    return new Promise((resolve, reject) => {
      let active = 0;
      let stopped = false;
      const shouldContinue = async () => {
        const ok = await this.shouldContinue();
        if (!ok) stopped = true;
        else topUp();
        return ok;
      };
      const settle = () => {
        if (active === 0) resolve(!stopped);
      };
      const spawn = () => {
        active += 1;
        store.drainHeadless({ concurrency: 1, shouldContinue }).then((ok) => {
          if (!ok) stopped = true;
          active -= 1;
          settle();
        }, (error) => {
          stopped = true;
          active -= 1;
          if (active === 0) reject(error);
        });
      };
      const topUp = () => {
        while (!stopped && active < lanes && (store.losslessQueue || []).length > active) spawn();
      };
      spawn();
    });
  }

  // Never waits on the API (SBHangingProtocols' cached list, else what it answered within its 800 ms) nor fails.
  async _protocols() {
    if (typeof this.options.getProtocols !== "function") return [];
    try {
      return (await this.options.getProtocols()) || [];
    } catch (error) {
      return [];
    }
  }

  async _station() {
    if (typeof this.options.getStation !== "function") return null;
    try {
      return (await this.options.getStation()) || null;
    } catch (error) {
      return null;
    }
  }

  // The prior the viewer would hang (HangingController: related search by PatientID + PatientBirthDate, selectPrior,
  // only the same patient), loaded into the same headless store. null when there is none.
  async _loadPrior(store, entry, summary, hanging) {
    const metadata = entry.metadata || {};
    const first = (value) => (Array.isArray(value) ? value[0] : value);
    const patientId = first(metadata.PatientID);
    const birthDate = first(metadata.PatientBirthDate);
    if (!patientId || !birthDate || typeof store.searchRelatedStudies !== "function") return null;
    try {
      const related = await store.searchRelatedStudies(patientId, birthDate);
      const row = hanging.selectPrior(summary, related || []);
      if (!row) return null;
      const prior = await store.getOrLoadStudy(row.studyInstanceUID);
      if (!sbWarmSamePatient(metadata, prior && prior.metadata) || !(prior.seriesList || []).length) return null;
      return prior;
    } catch (error) {
      console.warn("[study-warmer] prior not warmed", error && error.message ? error.message : error);
      return null;
    }
  }
}

// SurfaceManager.isSamePatient (not loaded on the worklist): PatientID and PatientBirthDate both present and equal.
function sbWarmSamePatient(a, b) {
  const norm = (v) => String(Array.isArray(v) ? v[0] : v == null ? "" : v).trim();
  const id = norm(a && a.PatientID);
  const dob = norm(a && a.PatientBirthDate);
  return !!id && !!dob && id === norm(b && b.PatientID) && dob === norm(b && b.PatientBirthDate);
}

// study-store.js's texture keys (globals on the pages, the module in node). null without them.
function sbWarmKey(kind, entry, seriesInfo) {
  let keys = null;
  if (typeof getGpuVolumeCacheKey === "function") keys = { getGpuVolumeCacheKey, getGpuStackCacheKey };
  else if (typeof require === "function") keys = require("./viewer/study-store.js");
  if (!keys) return null;
  return kind === "volume"
    ? keys.getGpuVolumeCacheKey(entry.studyInstanceUID, seriesInfo.seriesInstanceUID)
    : keys.getGpuStackCacheKey("series", entry.studyInstanceUID, seriesInfo.id, null);
}

// Removes the queued lossless tasks `match` picks from a headless store (its queue and dedup set). -> those tasks.
function sbWarmTakeLosslessTasks(store, match) {
  const queue = store.losslessQueue || [];
  const taken = [];
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!match(queue[i])) continue;
    taken.unshift(queue[i]);
    queue.splice(i, 1);
  }
  for (const task of taken) if (store.losslessQueuedKeys) store.losslessQueuedKeys.delete(task.cacheKey);
  return taken;
}

// Same-tab hand-off: the worklist navigates to the viewer in the same tab (the default), so it
// leaves the studies after the opened one in sessionStorage for the viewer to warm.
function sbWarmHandOff(uids) {
  try {
    const list = (uids || []).filter(Boolean);
    if (list.length === 0) return;
    sessionStorage.setItem(SB_WARM_DEFAULTS.handOffKey, JSON.stringify({ at: Date.now(), studies: list }));
  } catch (error) {
    // Storage blocked: the viewer just does not warm them.
  }
}

function sbWarmTakeHandOff() {
  try {
    const raw = sessionStorage.getItem(SB_WARM_DEFAULTS.handOffKey);
    if (!raw) return [];
    sessionStorage.removeItem(SB_WARM_DEFAULTS.handOffKey);
    const value = JSON.parse(raw);
    if (!value || !Array.isArray(value.studies) || Date.now() - Number(value.at) > SB_WARM_DEFAULTS.handOffMaxAgeMs) return [];
    return value.studies.filter((uid) => typeof uid === "string" && uid);
  } catch (error) {
    return [];
  }
}

// ---- Page wiring (browser only) ----

function sbWarmBrowserSupported() {
  if (typeof SBCacheCoordination === "undefined" || !SBCacheCoordination.supported) return false;
  if (typeof navigator === "undefined" || !navigator.storage || !navigator.storage.getDirectory) return false;
  return typeof StudyStore === "function" && typeof RenderSocket === "function";
}

function sbWarmHelpers() {
  return { getSeriesImageInstances, getSeriesPdfInstances, getFrameCountForInstance };
}

// Both pages load every eligibility check (#861: js/viewer/lossless-eligibility.js on the worklist,
// viewport-controller.js on a viewer), so every series' texture is known. Without them (a stale
// cached page) only a volume is.
function sbWarmLosslessKnown(seriesInfo) {
  if (typeof SBLosslessEligibility !== "undefined") return true;
  const fullChecks = typeof vcHasOverlayPlane === "function" && typeof vcColorPassthroughEligible === "function";
  if (fullChecks) return true;
  return typeof MprController !== "undefined" && MprController.isSeriesEligible(seriesInfo);
}

// The org and personal hanging protocols (js/viewer/hanging-protocol-client.js): loaded once per page,
// then the store's latest list (its cached copy at once, refreshed in the background). [] without it.
function sbWarmProtocolSource() {
  if (typeof SBHangingProtocols === "undefined") return () => Promise.resolve([]);
  let store = null;
  let loaded = null;
  return () => {
    if (!store) {
      store = SBHangingProtocols.createStore();
      loaded = store.load();
    }
    return loaded.then(() => store.list());
  };
}

// Whether the viewer will open on a reading station (js/reading-station.js: the saved station for these
// screens, read without a permission prompt) - the worklist then opens it in the station's primary window,
// where HangingController fits the protocol to its viewer sections. -> { sections } or null. Bounded like
// the viewer's own check.
async function sbWarmStation() {
  if (typeof SBReadingStation === "undefined" || !SBReadingStation.isSupported()) return null;
  const screens = await Promise.race([
    SBReadingStation.getScreens({ prompt: false }).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), SB_WARM_DEFAULTS.stationTimeoutMs)),
  ]);
  const resolved = screens ? SBReadingStation.resolve(screens) : null;
  if (!resolved || !resolved.primary) return null;
  return { sections: 1 + (resolved.secondaries || []).length };
}

function sbWarmIsLosslessCached(cacheKey) {
  return typeof opfsVolumeCache !== "undefined" && typeof opfsVolumeCache.hasEntry === "function" ? opfsVolumeCache.hasEntry(cacheKey) : Promise.resolve(false);
}

// Polls (never listens - RenderSocket has no off()) until the socket is connected.
async function sbWarmEnsureConnected(socket, timeoutMs = 15000) {
  if (socket.wsReady) return socket;
  if (socket.idleClosed) {
    await socket._resumeFromIdle();
    return socket;
  }
  if (!socket.ws) {
    await socket.connect();
    return socket;
  }
  const startedAt = Date.now();
  while (!socket.wsReady) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("render socket not connected");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return socket;
}

// portal/index.html: opening(uid, nextUids), setList(uids), decorateRows(). No hover warm (#1484: Archive retrieval
// cost of studies hovered and never opened).
const SBWorklistWarm = (() => {
  let warmer = null;
  let socket = null;
  let connectPromise = null;
  let readyPromise = null;
  let listenersInstalled = false;
  // Set by opening(): the studies to hand to a viewer that replaces this page in the same tab.
  let handOffOnLeave = null;
  const states = new Map(); // studyUid -> "warming" | "ready"
  const changeListeners = new Set();

  function getSocket() {
    if (!socket) socket = new RenderSocket({ trackInput: false });
    if (!connectPromise) {
      connectPromise = sbWarmEnsureConnected(socket).finally(() => {
        connectPromise = null;
      });
    }
    return connectPromise;
  }

  function rowFor(uid) {
    return $(".studylist tbody tr.study-item").filter(function () { return this.id === uid; });
  }

  const STATE_TITLES = {
    ready: "Cached in this browser - opens from local disk",
    warming: "Caching in this browser...",
  };

  // A dot on the row's storage icon, and the same words in the icon's own tooltip (the dot alone is
  // too small a target to hover).
  function decorateRow($row, state) {
    $row.toggleClass("sb-warm-warming", state === "warming").toggleClass("sb-warm-ready", state === "ready");
    const $label = $row.find(".tools > label").first();
    $label.find(".sb-warm-dot").remove();
    const $icon = $label.children(".glyphicon").first();
    if ($icon.length) {
      if ($icon.attr("data-sb-title") == null) $icon.attr("data-sb-title", $icon.attr("title") || "");
      const base = $icon.attr("data-sb-title");
      $icon.attr("title", state ? (base ? `${base} - ${STATE_TITLES[state]}` : STATE_TITLES[state]) : base);
    }
    if (state) {
      $label.append($("<span class='sb-warm-dot'></span>").attr("title", STATE_TITLES[state]));
    }
  }

  // Rows whose study is already in this browser's cache - from this page, an earlier page or a
  // viewer - start out "ready" (a warm in progress keeps its own state). Thumbnails alone don't
  // count: the hover preview writes those too.
  let lookupSeq = 0;
  async function markCachedRows() {
    if (typeof opfsCache === "undefined" || typeof opfsVolumeCache === "undefined") return;
    const uids = [];
    $(".studylist tbody tr.study-item").each(function () {
      if (this.id && !states.has(this.id)) uids.push(this.id);
    });
    if (uids.length === 0) return;
    const seq = ++lookupSeq;
    const [frames, textures] = await Promise.all([opfsCache.findStudies(uids), opfsVolumeCache.findStudies(uids)]);
    if (seq !== lookupSeq) return; // the list re-rendered meanwhile; that render looks again
    for (const uid of uids) {
      if (states.has(uid) || !(frames.has(uid) || textures.has(uid))) continue;
      states.set(uid, "ready");
      decorateRow(rowFor(uid), "ready");
    }
  }

  function onState(uid, state) {
    if (state) states.set(uid, state);
    else states.delete(uid);
    decorateRow(rowFor(uid), state);
    // A stopped or failed warm may still have left (or found) part of the study cached.
    if (!state) markCachedRows().catch(() => {});
    for (const listener of changeListeners) {
      try {
        listener(uid, state);
      } catch (error) {
        console.warn("[study-warmer] change listener failed", error);
      }
    }
  }

  async function requeueEvicted(w, uids) {
    const warmed = (uids || []).filter((uid) => w.queue.done.has(uid) && !w.queue.excluded.has(uid));
    if (warmed.length === 0 || typeof opfsCache === "undefined" || typeof opfsVolumeCache === "undefined") return;
    const [frames, textures] = await Promise.all([opfsCache.findStudies(warmed), opfsVolumeCache.findStudies(warmed)]);
    let evicted = false;
    for (const uid of warmed) {
      if (w.options.gpu ? textures.has(uid) : frames.has(uid) || textures.has(uid)) continue;
      w.queue.forget(uid);
      evicted = true;
    }
    if (evicted && warmer === w) w.schedule();
  }

  function ensureStarted() {
    if (warmer) return warmer;
    if (!sbWarmBrowserSupported()) return null;
    // Initializing the pools also requests persistent storage (navigator.storage.persist()).
    readyPromise = Promise.all([opfsCache.init(false), opfsVolumeCache.init(false), opfsThumbnailCache.init(false)]);
    warmer = new StudyWarmer({
      mode: "worklist",
      coordination: SBCacheCoordination,
      budget: contentCacheBudget,
      getSocket: async () => {
        const [frames, textures, thumbs] = await readyPromise;
        if (!frames || !textures || !thumbs) throw new Error("browser cache unavailable");
        return getSocket();
      },
      createStore: (s) => new StudyStore(s, {
        headless: true,
        priority: SB_WARM_DEFAULTS.priority,
        // The viewer's primary pane in its 1x1 layout: the window minus the series column and toolbars.
        viewportSize: () => ({ width: Math.max(256, window.innerWidth - 200), height: Math.max(256, window.innerHeight - 100) }),
      }),
      gpu: typeof resolveGpuRenderMode === "function" && !!resolveGpuRenderMode(),
      losslessKnown: sbWarmLosslessKnown,
      helpers: sbWarmHelpers(),
      getProtocols: sbWarmProtocolSource(),
      getStation: sbWarmStation,
      isLosslessCached: sbWarmIsLosslessCached,
      concurrency: 3,
      losslessConcurrency: SB_WARM_DEFAULTS.losslessConcurrency,
      onState,
    });
    if (!listenersInstalled) {
      listenersInstalled = true;
      // Back from a viewer in another window (or tab): pick up what was left.
      const resume = () => {
        if (warmer && !document.hidden) warmer.schedule();
      };
      window.addEventListener("focus", resume);
      document.addEventListener("visibilitychange", resume);
      // Leaving the page (bfcache or not): stop, and close the socket - an open WebSocket keeps the
      // list out of the back/forward cache. A page restored from it starts a fresh warmer on the
      // next request.
      window.addEventListener("pagehide", () => {
        // Only a page that really leaves hands off: with a reading station (#678) the viewer opens
        // in its own window, this page stays, and the viewer gets the list on sb-cache instead.
        if (handOffOnLeave) sbWarmHandOff(handOffOnLeave);
        handOffOnLeave = null;
        if (warmer) warmer.abort();
        if (socket) socket.teardownForUnload();
        socket = null;
        warmer = null;
      });
    }
    return warmer;
  }

  return {
    // The user opens `uid` in the viewer: what comes after it is warmed by whoever is the writer -
    // the viewer (its window holds sb-viewer-active: this page posts the list on sb-cache, or, when
    // the viewer replaces this page in the same tab, hands it over on pagehide) or, once no viewer
    // is open, this page.
    opening(uid, nextUids) {
      const w = ensureStarted();
      if (!w) return;
      const next = (nextUids || []).filter((u) => u && u !== uid);
      w.queue.markDone(uid);
      next.slice().reverse().forEach((u) => w.queue.request(u));
      handOffOnLeave = w.queue.pending();
      w.schedule();
    },
    // The reading list's top unread, unclaimed rows (rdWarmTop), in list order. A row warmed earlier
    // whose textures (frames, without GPU textures) have all left the cache is warmed again now
    // rather than after rewarmAfterMs.
    setList(uids) {
      const w = ensureStarted();
      if (!w) return;
      w.setList(uids);
      requeueEvicted(w, uids).catch((error) => console.warn("[study-warmer] cache lookup failed", error));
    },
    // After the list re-renders its rows.
    decorateRows() {
      $(".studylist tbody tr.study-item").each(function () {
        const state = states.get(this.id);
        if (state) decorateRow($(this), state);
      });
      markCachedRows().catch((error) => console.warn("[study-warmer] cache lookup failed", error));
    },
    // The pending list (tests / debugging).
    pending() {
      return warmer ? warmer.queue.pending() : [];
    },
    // For the Browser cache panel (#708): { active, warming: uid | null, pending: n, stopped:
    // "viewer" | "full" | null }. active is false until the first open or reading list starts it.
    status() {
      let warming = null;
      for (const [uid, state] of states) if (state === "warming") warming = uid;
      if (!warmer) return { active: false, warming: null, pending: 0, stopped: null };
      const pending = warmer.queue.pending().filter((uid) => uid !== warming).length;
      return { active: true, warming, pending, stopped: warming ? null : warmer.stopReason === "aborted" ? null : warmer.stopReason };
    },
    // fn(uid, state) on every warm state change. Returns an unsubscribe function.
    onChange(fn) {
      changeListeners.add(fn);
      return () => changeListeners.delete(fn);
    },
    // The cache was cleared (#708): stop, forget what this page warmed (so it can be warmed again)
    // and take the dots off. The next open or reading list starts a fresh warmer.
    reset() {
      if (warmer) warmer.abort();
      warmer = null;
      handOffOnLeave = null;
      lookupSeq++;
      const uids = [...states.keys()];
      states.clear();
      for (const uid of uids) decorateRow(rowFor(uid), null);
    },
    // A study was removed from the cache (#708).
    forget(uid) {
      if (states.get(uid) === "warming") return;
      states.delete(uid);
      if (warmer) warmer.queue.forget(uid);
      decorateRow(rowFor(uid), null);
    },
  };
})();

// portal/viewer.html: start({studyStore, source, openStudyUid}) once the pools are ready. `source` is the viewer's
// StudySource (js/viewer/study-source.js, #1511): no warming unless it can("warm"); the warm stores read through it too.
const SBViewerWarm = (() => {
  let warmer = null;
  return {
    start({ studyStore, source, openStudyUid }) {
      if (warmer || typeof SBCacheCoordination === "undefined") return;
      // This page is a cache writer for as long as it is open.
      SBCacheCoordination.holdViewerActive();
      if (!source || (typeof source.can === "function" && !source.can("warm"))) return;
      if (!sbWarmBrowserSupported()) return;
      // A group-session viewer (#385 telerad groups) reads with another org's token; the lists it
      // could receive belong to the home org.
      if (typeof getUrlParameters === "function" && getUrlParameters().rg) return;
      if (opfsCache.cacheDisabled || !opfsCache.enabled) return;
      warmer = new StudyWarmer({
        mode: "viewer",
        coordination: SBCacheCoordination,
        budget: contentCacheBudget,
        // Connecting is the transport's business (a remote source's RenderSocket); the stores get the source.
        getSocket: () => sbWarmEnsureConnected(source.transport || source).then(() => source),
        createStore: (s) => new StudyStore(s, { headless: true, priority: SB_WARM_DEFAULTS.priority }),
        gpu: typeof resolveGpuRenderMode === "function" && !!resolveGpuRenderMode(),
        losslessKnown: sbWarmLosslessKnown,
        helpers: sbWarmHelpers(),
        getProtocols: sbWarmProtocolSource(),
        getStation: sbWarmStation,
        isLosslessCached: sbWarmIsLosslessCached,
        // Never ahead of the open study: its metadata has loaded and both its queues are empty.
        isIdle: () => studyStore.isIdle() && (!openStudyUid || !!(studyStore.getEntry(openStudyUid) || {}).loaded),
        concurrency: 1,
        exclude: [openStudyUid],
      });
      SBCacheCoordination.onWarm((studies) => warmer.setList(studies));
      const handedOff = sbWarmTakeHandOff();
      if (handedOff.length > 0) warmer.setList(handedOff);
      window.addEventListener("pagehide", () => warmer.abort());
    },
  };
})();

// Node (test/study-warmer.test.js); a no-op in the browser, where these are plain globals.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    planStudyWarm, sbWarmEffectiveProtocol, sbWarmPaneSeries, sbWarmLosslessKnown, StudyWarmQueue, StudyWarmer, SB_WARM_DEFAULTS,
  };
}
