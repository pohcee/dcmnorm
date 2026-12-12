/**
 * ViewerMetrics - one timing report per viewer session (the study this page was opened for),
 * sent to api-server's POST /metrics/viewer-session and from there to BigQuery
 * (sb_metrics.viewer_sessions), where SafeBridge Admin's Viewing page reads it. `viewer` is
 * always "web" (rows before 2026-10-25 can also say "desktop": the desktop viewer, removed in
 * #682). Column definitions: sb-api shared-server/core/viewer-session.js (the server-side
 * whitelist) and the safebridge repo's docs/metrics-platform-contract.md > "Viewer sessions".
 *
 * Time base: every *_ms milestone is relative to t0 = the worklist click (`t0` URL param, epoch
 * ms, set by portal/index.html), else this page's navigation
 * start. Durations (opfs_init_ms, metadata_ms, ...) are plain elapsed times.
 *
 * Open source (#868): portal/index.html and the reading bar add `src` (worklist | reading_list | read_next | other) to
 * the viewer URLs they build; a URL without one is a deep_link. Both `t0` and `src` are removed from the address bar
 * once read, so a reload or a copied link doesn't claim them again.
 *
 * Purely observational: every entry point swallows its own errors, nothing here is awaited by
 * the viewer, and a report that fails to send is dropped. Disabled with `?nometrics`.
 *
 * Reports: #1 when the whole study has loaded (or REPORT_TIMEOUT_MS after open, whichever is
 * first); a final one on pagehide with the session's interaction totals. Both carry the same
 * session_id; the viewer_sessions_latest view keeps the newest.
 */
class ViewerMetrics {
  static REPORT_TIMEOUT_MS = 180000;
  static MAX_SAMPLES = 5000;
  static MAX_SERIES = 100;
  // Priors (other studies whose metadata loaded in the session) with their own record in the report (#868).
  static MAX_PRIORS = 3;
  static OPEN_SOURCES = ["worklist", "reading_list", "read_next", "other"];
  static TEXTURE_ACTIONS = ["studies.mprVolumeTexture", "studies.imageStackTexture", "studies.imageTexture"];
  // Server codes for a lossless tier that can never work for this content: the viewer falls back
  // to the next tier by design. Still listed in `errors` (how often fallbacks happen is useful),
  // but not counted as request_errors. Keep in step with sb-admin's server/viewing.js FALLBACK_CODES.
  static FALLBACK_CODES = new Set(["FRAME_DIMENSION_MISMATCH", "FRAME_STACK_MIXED", "COLOR_PASSTHROUGH_ELIGIBLE", "VOLUME_UNSUPPORTED", "GPU_VOLUME_TOO_LARGE"]);

  constructor({ studyUid, studyStore, source }) {
    this.studyUid = studyUid || null;
    this.studyStore = studyStore;
    this.source = source;
    const params = new URLSearchParams(window.location.search);
    // Metrics go to the API: off for a StudySource without the server (#1511).
    const serverOk = !source || typeof source.can !== "function" || source.can("server");
    this.enabled = !!this.studyUid && !params.has("nometrics") && serverOk;
    this.sessionId = (window.crypto && typeof window.crypto.randomUUID === "function") ? window.crypto.randomUUID() : createGUID();
    this.viewer = "web";
    this.perfRun = params.get("perfrun");
    const src = params.get("src");
    this.openSource = src == null ? "deep_link" : ViewerMetrics.OPEN_SOURCES.includes(src) ? src : "other";
    this.readingSession = !!params.get("rs");

    // t0: a click timestamp only counts when it's plausible (before now, < 10 min ago),
    // so a reload of a URL that still carried an old t0 falls back to navigation start.
    const nowEpoch = Date.now();
    const t0Param = Number(params.get("t0"));
    if (Number.isFinite(t0Param) && t0Param > 0 && t0Param <= nowEpoch && nowEpoch - t0Param < 10 * 60 * 1000) {
      this.t0Epoch = t0Param;
      this.t0Source = "click";
    } else {
      this.t0Epoch = performance.timeOrigin;
      this.t0Source = "navigation";
    }
    this._stripOpenParamsFromUrl(params);

    this.m = {}; // milestone/duration fields, already in report column names
    this.imageRenderSamples = [];
    this.renderRttSamples = [];
    this.serverRenderSamples = [];
    this.interactiveQueueSamples = [];
    this.prefetchQueueSamples = [];
    this.serverWorkSamples = [];
    this.textureQueueMax = null;
    this.cancelledRequests = 0;
    this.errorCounts = new Map(); // "action|code" -> count
    this.textureRequests = 0; // every study's (the texture_requests column)
    this.currentTextureFetches = 0; // the session's own study's
    this.textureRttMax = null;
    this.renderRequests = 0;
    this.requestErrors = 0;
    this.wsReconnects = 0;
    this.priorMetadataMs = [];
    this.priors = new Map(); // studyUid -> per-prior state (_newPrior), the first MAX_PRIORS loaded
    // Series (UIDs) of the session's own study whose lossless texture came from render-server, as of now; at the first
    // paint it tells a GPU image drawn from a browser-cached texture (local-warm) from a fetched one.
    this.firstImageTextureFetched = false;
    this.seriesState = new Map(); // seriesIndex -> {losslessMs, fetchMs, bytes, buildMs, fetched}
    this.texturesBySeriesUid = new Map(); // seriesInstanceUID -> {fetchMs, bytes, buildMs}
    this.primarySeries = null;
    this.firstImageSource = null;
    this.reportSeq = 0;
    this.loadedReported = false;
    this.visibleMs = 0;
    this._visibleSince = document.visibilityState === "visible" ? performance.now() : null;

    if (!this.enabled) return;
    this._observeTransport();
    this._observePage();
    this._timeoutHandle = setTimeout(() => this._send("timeout"), ViewerMetrics.REPORT_TIMEOUT_MS);
  }

  // ms since t0 for a performance.now() timestamp (or now).
  _sinceT0(perfNow = performance.now()) {
    return Math.max(0, Math.round(performance.timeOrigin + perfNow - this.t0Epoch));
  }

  _safe(fn) {
    if (!this.enabled) return;
    try {
      fn();
    } catch (error) {
      console.warn("[viewer-metrics]", error);
    }
  }

  _stripOpenParamsFromUrl(params) {
    try {
      if (!params.has("t0") && !params.has("src")) return;
      params.delete("t0");
      params.delete("src");
      const query = params.toString();
      window.history.replaceState(window.history.state, "", window.location.pathname + (query ? `?${query}` : "") + window.location.hash);
    } catch (_) {
      // Cosmetic only.
    }
  }

  // ---- transport (RenderSocket) ----

  _observeTransport() {
    if (!this.source || typeof this.source.onRequestComplete !== "function") return;
    this.source.onRequestComplete((info) => this._safe(() => this._onRequest(info)));
    let everConnected = false;
    let lastStatus = null;
    this.source.on("status", (value) => this._safe(() => {
      // Resuming after an idle disconnect (RenderSocket "idle") is not a dropped connection.
      if (value === "connected") everConnected = true;
      else if (value === "connecting" && everConnected && lastStatus !== "idle") this.wsReconnects += 1;
      lastStatus = value;
    }));
  }

  _onRequest({ action, payload, ms, bytes, ok, response, errorCode }) {
    if (!ok) {
      if (errorCode === "CANCELLED") {
        this.cancelledRequests += 1;
      } else if (action !== "ping" && action !== "studies.cancel") {
        if (!ViewerMetrics.FALLBACK_CODES.has(errorCode)) this.requestErrors += 1;
        const key = `${action}|${errorCode || "ERROR"}`;
        this.errorCounts.set(key, (this.errorCounts.get(key) || 0) + 1);
      }
      return;
    }
    // Server work-scheduler timing (render-server ws/work-scheduler.js).
    const queueMs = response && response.queueMs != null ? Number(response.queueMs) : null;
    const workMs = response && response.workMs != null ? Number(response.workMs) : null;
    if (action === "studies.render") {
      this.renderRequests += 1;
      this._push(this.renderRttSamples, ms);
      if (response && response.renderMs != null) this._push(this.serverRenderSamples, Number(response.renderMs));
      if (queueMs != null) this._push(payload && payload.priority === "interactive" ? this.interactiveQueueSamples : this.prefetchQueueSamples, queueMs);
      if (workMs != null) this._push(this.serverWorkSamples, workMs);
    } else if (ViewerMetrics.TEXTURE_ACTIONS.includes(action)) {
      this.textureRequests += 1;
      if (queueMs != null) this.textureQueueMax = Math.max(this.textureQueueMax || 0, Math.round(queueMs));
      this.textureRttMax = Math.round(Math.max(this.textureRttMax || 0, ms));
      const seriesUid = (payload && payload.seriesInstanceUID) || (response && response.seriesInstanceUID);
      const studyUid = payload && payload.studyInstanceUID;
      if (studyUid === this.studyUid) {
        this.currentTextureFetches += 1;
        if (seriesUid) {
          const t = this.texturesBySeriesUid.get(seriesUid) || { fetchMs: 0, bytes: 0, buildMs: null };
          t.fetchMs = Math.round(Math.max(t.fetchMs, ms));
          t.bytes += bytes || 0;
          if (response && response.volumeBuildMs != null) t.buildMs = Number(response.volumeBuildMs);
          this.texturesBySeriesUid.set(seriesUid, t);
        }
      } else if (studyUid && this.priors.has(studyUid)) {
        const prior = this.priors.get(studyUid);
        prior.textureFetches += 1;
        if (seriesUid) prior.texturedSeries.add(seriesUid);
      }
    }
  }

  _push(samples, value) {
    if (!Number.isFinite(value) || samples.length >= ViewerMetrics.MAX_SAMPLES) return;
    samples.push(value);
  }

  // ---- page lifecycle ----

  _observePage() {
    document.addEventListener("visibilitychange", () => this._safe(() => {
      if (document.visibilityState === "visible") {
        this._visibleSince = performance.now();
      } else if (this._visibleSince != null) {
        this.visibleMs += performance.now() - this._visibleSince;
        this._visibleSince = null;
      }
    }));
    window.addEventListener("pagehide", () => this._send("final", { keepalive: true }));
  }

  // "Viewer visible": first contentful paint where the browser reports it (Chromium/Firefox/
  // Safari), else DOMContentLoaded (WebKitGTK has no paint timing).
  _viewerVisibleMs() {
    try {
      const fcp = performance.getEntriesByName("first-contentful-paint")[0];
      if (fcp) return this._sinceT0(fcp.startTime);
      const nav = performance.getEntriesByType("navigation")[0];
      if (nav && nav.domContentLoadedEventEnd > 0) return this._sinceT0(nav.domContentLoadedEventEnd);
    } catch (_) {
      // Unsupported - leave null.
    }
    return null;
  }

  // ---- boot phases (viewer.html) ----

  markDuration(field, ms) {
    this._safe(() => {
      if (Number.isFinite(ms)) this.m[field] = Math.round(ms);
    });
  }

  markPriorSearch(ms, priorsFound) {
    this._safe(() => {
      this.m.prior_search_ms = Math.round(ms);
      this.m.priors_found = priorsFound;
    });
  }

  // ---- StudyStore notifications ----

  // A study's studies.metadata resolved (StudyStore.getOrLoadStudy) - the session's own study, or
  // a prior/related one.
  onStudyLoaded(entry) {
    this._safe(() => {
      if (entry.studyInstanceUID !== this.studyUid) {
        if (entry.metadataMs != null) this.priorMetadataMs.push(entry.metadataMs);
        if (!this.priors.has(entry.studyInstanceUID) && this.priors.size < ViewerMetrics.MAX_PRIORS) {
          this.priors.set(entry.studyInstanceUID, this._newPrior(entry));
        }
        return;
      }
      if (entry.metadataRequestedAt != null) this.m.metadata_request_ms = this._sinceT0(entry.metadataRequestedAt);
      this.m.metadata_ms = entry.metadataMs;
      this.m.metadata_from_cache = !!entry.fromCache;
      // render-server says when this open joined a load already in flight (#868); "warm" = a warm had started it.
      this.m.warm_joined = entry.joinedLoad === "warm";
      this.m.archive_retrieve_ms = entry.retrieveMs;
      this.m.archive_decompress_ms = entry.decompressMs;
      this.m.metadata_parse_ms = entry.parseMs;
      this.studyBytes = entry.archiveBytes != null ? entry.archiveBytes : null;
    });
  }

  _newPrior(entry) {
    return {
      index: this.priors.size,
      metadataRequestMs: entry.metadataRequestedAt != null ? this._sinceT0(entry.metadataRequestedAt) : null,
      metadataMs: entry.metadataMs != null ? entry.metadataMs : null,
      fromCache: !!entry.fromCache,
      retrieveMs: entry.retrieveMs != null ? entry.retrieveMs : null,
      warmJoined: entry.joinedLoad === "warm",
      firstImageMs: null,
      firstImageTier: null,
      firstImageSource: null,
      firstImageTextureFetched: false,
      firstLosslessMs: null,
      allSeriesLosslessMs: null,
      losslessBySeries: new Map(), // seriesIndex -> milestone
      textureFetches: 0,
      texturedSeries: new Set(),
    };
  }

  // Any thumbnail/frame/lossless/volume/stack cache-state change for one series
  // (StudyStore._notifyMetricsSeriesChanged).
  onSeriesChanged(studyUid, seriesIndex) {
    this._safe(() => {
      const prior = studyUid !== this.studyUid ? this.priors.get(studyUid) : null;
      if (studyUid !== this.studyUid && !prior) return;
      const group = this.studyStore.studyCacheGroups.get(studyUid);
      if (!group) return;
      const seriesEntry = group.seriesOrder[seriesIndex];
      if (!seriesEntry) return;
      const now = performance.now();
      if (prior) {
        this._onPriorSeriesChanged(prior, group, seriesIndex, seriesEntry, now);
        return;
      }

      if (this.m.first_thumbnail_ms == null && seriesEntry.thumbnailState && seriesEntry.thumbnailState.cachedFrames.size > 0) {
        this.m.first_thumbnail_ms = this._sinceT0(now);
      }
      if (this.m.all_thumbnails_ms == null && group.seriesOrder.every((s, i) => ViewerMetrics._thumbnailSettled(s, group.entry, i))) {
        this.m.all_thumbnails_ms = this._sinceT0(now);
      }

      const state = this._seriesState(seriesIndex);
      if (state.losslessMs == null && ViewerMetrics._seriesLossless(seriesEntry)) state.losslessMs = this._sinceT0(now);
      if (state.completeMs == null && ViewerMetrics._seriesComplete(seriesEntry)) state.completeMs = this._sinceT0(now);
      this._checkStudyMilestones(group, now);
    });
  }

  // A prior's lossless milestones: per series, then every lossless-eligible series.
  _onPriorSeriesChanged(prior, group, seriesIndex, seriesEntry, now) {
    if (!prior.losslessBySeries.has(seriesIndex) && ViewerMetrics._seriesLossless(seriesEntry)) prior.losslessBySeries.set(seriesIndex, this._sinceT0(now));
    if (prior.allSeriesLosslessMs != null) return;
    const eligible = group.seriesOrder.map((s, i) => [s, i]).filter(([s]) => ViewerMetrics._seriesLosslessEligible(s));
    if (eligible.length > 0 && eligible.every(([, i]) => prior.losslessBySeries.has(i))) {
      prior.allSeriesLosslessMs = Math.max(...eligible.map(([, i]) => prior.losslessBySeries.get(i)));
    }
  }

  // A series' thumbnail no longer holds up all_thumbnails_ms: it has none to get (SR, PDF ...), it landed or failed,
  // or it is a KOS/PR whose preview resolves to no image (StudyStore.loadThumbnail returns null for those without
  // ever marking them, #868 - they used to keep full_study_load_ms from ever being set).
  static _thumbnailSettled(seriesEntry, studyEntry, seriesIndex) {
    const thumb = seriesEntry.thumbnailState;
    if (!thumb || thumb.cachedFrames.size > 0 || thumb.failedFrames.size > 0) return true;
    const seriesInfo = studyEntry && studyEntry.seriesList ? studyEntry.seriesList[seriesIndex] : null;
    const kind = seriesInfo && seriesInfo.representative && seriesInfo.representative.kind;
    if ((kind === "kos" || kind === "pr") && typeof resolveThumbnailReferenceForSeries === "function") {
      return !resolveThumbnailReferenceForSeries(seriesInfo, studyEntry);
    }
    return false;
  }

  _seriesState(seriesIndex) {
    let s = this.seriesState.get(seriesIndex);
    if (!s) {
      s = { losslessMs: null, completeMs: null };
      this.seriesState.set(seriesIndex, s);
    }
    return s;
  }

  // Lossless for the whole series: its one shared volume/stack texture landed, or every image
  // instance that can go lossless did (exempt ones - burned-in overlay, JPEG-Baseline color
  // passthrough - never will, see StudyStore.enqueueSeriesForLosslessPrefetch).
  static _seriesLossless(seriesEntry) {
    if (seriesEntry.mprVolumeState && seriesEntry.mprVolumeState.built) return true;
    if (seriesEntry.stackState && seriesEntry.stackState.built) return true;
    const images = seriesEntry.instances.filter((i) => i.kind === "image" && i.totalFrames > 0 && !i.losslessExempt);
    return images.length > 0 && images.every((i) => i.losslessCached);
  }

  // Everything this series can show is local: lossless, or every frame/PDF cached lossy.
  static _seriesComplete(seriesEntry) {
    if (ViewerMetrics._seriesLossless(seriesEntry)) return true;
    const assets = seriesEntry.instances.filter((i) => i.totalFrames > 0);
    return assets.every((i) => i.losslessCached || i.cachedFrames.size >= i.totalFrames);
  }

  _checkStudyMilestones(group, now) {
    const states = group.seriesOrder.map((_, i) => this._seriesState(i));
    if (this.m.all_series_lossless_ms == null) {
      const eligible = group.seriesOrder.map((s, i) => [s, states[i]]).filter(([s]) => ViewerMetrics._seriesLosslessEligible(s));
      if (eligible.length > 0 && eligible.every(([, st]) => st.losslessMs != null)) {
        this.m.all_series_lossless_ms = Math.max(...eligible.map(([, st]) => st.losslessMs));
      }
    }
    const thumbsDone = this.m.all_thumbnails_ms != null;
    if (this.m.full_study_load_ms == null && thumbsDone && states.every((st, i) => st.completeMs != null || !ViewerMetrics._seriesHasAssets(group.seriesOrder[i]))) {
      this.m.full_study_load_ms = this._sinceT0(now);
      if (!this.loadedReported) {
        this.loadedReported = true;
        this._send("loaded");
      }
    }
  }

  // FOR PROCESSING series (raw mammo projections) are never prefetched (#1019), so they don't hold up the study milestones.
  static _seriesNotRead(seriesEntry) {
    return typeof hpIsForProcessing === "function" && hpIsForProcessing(seriesEntry);
  }

  static _seriesHasAssets(seriesEntry) {
    if (ViewerMetrics._seriesNotRead(seriesEntry)) return false;
    return seriesEntry.instances.some((i) => i.totalFrames > 0);
  }

  // A series can go lossless: it has a volume or stack to build, or at least one image that isn't
  // exempt (burned-in overlay, JPEG-Baseline color passthrough - those are shown as-is by design).
  static _seriesLosslessEligible(seriesEntry) {
    if (typeof resolveGpuRenderMode === "function" && !resolveGpuRenderMode()) return false;
    if (ViewerMetrics._seriesNotRead(seriesEntry)) return false;
    if (seriesEntry.mprVolumeState || seriesEntry.stackState) return true;
    return seriesEntry.instances.some((i) => i.kind === "image" && i.totalFrames > 0 && !i.losslessExempt);
  }

  // Every image render's start-to-paint time (ViewportController via StudyStore.recordImageRenderTiming).
  onImageRender(studyUid, ms) {
    this._safe(() => this._push(this.imageRenderSamples, ms));
  }

  // ---- paints (ViewportController.updateQualityHud) ----

  // paintSource: "server" | "memory" | "opfs" (a memory-cache image the prefetch read from OPFS reports "opfs",
  // viewport-controller.js); unset for GPU paints.
  onPaint({ studyUid, seriesInfo, seriesIndex, status, paintSource, isActivePane }) {
    this._safe(() => {
      if (!status) return;
      const now = performance.now();
      const source = paintSource || (status.mode === "client" ? "gpu" : "server");
      const seriesUid = seriesInfo && seriesInfo.seriesInstanceUID;
      if (studyUid !== this.studyUid) {
        const prior = this.priors.get(studyUid);
        if (!prior) return;
        if (prior.firstImageMs == null) {
          prior.firstImageMs = this._sinceT0(now);
          prior.firstImageTier = status.finalQuality ? "lossless" : "lossy";
          prior.firstImageSource = source;
          prior.firstImageTextureFetched = seriesUid ? prior.texturedSeries.has(seriesUid) : prior.textureFetches > 0;
        }
        if (prior.firstLosslessMs == null && status.finalQuality && isActivePane) prior.firstLosslessMs = this._sinceT0(now);
        return;
      }
      if (this.m.first_image_ms == null) {
        this.m.first_image_ms = this._sinceT0(now);
        this.m.first_image_tier = status.finalQuality ? "lossless" : "lossy";
        this.m.first_image_source = source;
        this.primarySeries = { seriesInfo, seriesIndex };
        // Only this study's own texture fetches count (#868: a prior's or the warmer's used to make a local-warm
        // open look server-warm), and only for the series on screen.
        this.firstImageTextureFetched = seriesUid ? this.texturesBySeriesUid.has(seriesUid) : this.currentTextureFetches > 0;
      }
      if (this.m.first_lossless_ms == null && status.finalQuality && isActivePane) {
        this.m.first_lossless_ms = this._sinceT0(now);
      }
    });
  }

  // ---- 3D (#1076) ----

  static VR_SOURCES = ["resident", "cache", "downsampled", "full"];

  // A pane's switch to 3D drew its first frame (firstFrameMs + source: ms from the request - click / key / hanging
  // protocol - to that frame; source resident | cache | downsampled | full). A downsampled first frame may be followed
  // by a second call for the same switch with only fullFrameMs, when the full volume lands. Every switch counts in
  // vr_opens; the vr_first_frame_* / vr_full_frame_ms columns describe the session's first switch. They live in this.m,
  // so a switch after report #1 still reaches the final report.
  onVolumeRender({ firstFrameMs, fullFrameMs, source } = {}) {
    this._safe(() => {
      const ms = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
      const first = ms(firstFrameMs);
      const full = ms(fullFrameMs);
      if (first != null) {
        this.m.vr_opens = (this.m.vr_opens || 0) + 1;
        if (this.m.vr_first_frame_ms != null) return;
        this.m.vr_first_frame_ms = first;
        if (ViewerMetrics.VR_SOURCES.includes(source)) this.m.vr_first_frame_source = source;
        // Only a downsampled first frame is not already full resolution.
        if (full != null) this.m.vr_full_frame_ms = full;
        else if (source !== "downsampled") this.m.vr_full_frame_ms = first;
        return;
      }
      if (full != null && this.m.vr_first_frame_ms != null && this.m.vr_full_frame_ms == null) this.m.vr_full_frame_ms = full;
    });
  }

  // ---- report ----

  static _percentile(samples, p) {
    if (!samples.length) return null;
    const sorted = [...samples].sort((a, b) => a - b);
    return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]);
  }

  static seriesKind(seriesInfo) {
    if (!seriesInfo) return null;
    const images = getSeriesImageInstances(seriesInfo);
    if (images.length === 0) {
      const rep = seriesInfo.representative && seriesInfo.representative.kind;
      return rep === "pdf" ? "pdf" : rep === "sr" ? "sr" : "other";
    }
    if (typeof MprController !== "undefined" && MprController.isSeriesEligible(seriesInfo)) return "volume";
    // A multi-image series that can't be one texture array loads per image (see isFrameStackEligible).
    if (images.length > 1) return seriesInfo.stackEligible === false ? "frame" : "stack";
    return getFrameCountForInstance(images[0]) > 1 ? "cine" : "frame";
  }

  _seriesShape(entry, seriesInfo) {
    const images = getSeriesImageInstances(seriesInfo);
    const first = images[0] ? findInstanceMetadataInStudy(entry.metadata, images[0].seriesInstanceUID, images[0].sopInstanceUID) : null;
    return {
      modality: seriesInfo.modality || null,
      kind: ViewerMetrics.seriesKind(seriesInfo),
      instances: (seriesInfo.instances || []).length,
      frames: images.reduce((sum, i) => sum + getFrameCountForInstance(i), 0),
      image_rows: first ? Number(first.Rows) || null : null,
      image_cols: first ? Number(first.Columns) || null : null,
      transfer_syntax: first ? first.TransferSyntaxUID || null : null,
    };
  }

  // What a study was served from before this session touched it: this browser's cache (local-warm: the first image
  // came from OPFS - directly, or through the memory cache the prefetch filled from OPFS - or is a GPU image whose
  // texture was not fetched from render-server in this session), the render-server's already-extracted copy - its
  // metadata cache, or files still on disk so no archive retrieve happened (server-warm) - or nothing (cold). A
  // "memory" first image the prefetch got from render-server doesn't count as local: that's this session's own
  // prefetch winning the race with the pane's request. Used for the session's study and for each prior.
  static _classifyCache({ firstImageSource, firstImageTextureFetched, fromCache, metadataMs, retrieveMs }) {
    if (firstImageSource === "opfs") return "local-warm";
    if (firstImageSource === "gpu" && !firstImageTextureFetched) return "local-warm";
    if (fromCache) return "server-warm";
    if (metadataMs != null && retrieveMs == null) return "server-warm";
    return "cold";
  }

  _cacheState() {
    return ViewerMetrics._classifyCache({
      firstImageSource: this.m.first_image_source,
      firstImageTextureFetched: this.firstImageTextureFetched,
      fromCache: this.m.metadata_from_cache,
      metadataMs: this.m.metadata_ms,
      retrieveMs: this.m.archive_retrieve_ms,
    });
  }

  _priorReports() {
    return [...this.priors.values()].map((p) => ({
      prior_index: p.index,
      metadata_request_ms: p.metadataRequestMs,
      metadata_ms: p.metadataMs,
      metadata_from_cache: p.fromCache,
      warm_joined: p.warmJoined,
      cache_state: ViewerMetrics._classifyCache({
        firstImageSource: p.firstImageSource,
        firstImageTextureFetched: p.firstImageTextureFetched,
        fromCache: p.fromCache,
        metadataMs: p.metadataMs,
        retrieveMs: p.retrieveMs,
      }),
      first_image_ms: p.firstImageMs,
      first_image_tier: p.firstImageTier,
      first_image_source: p.firstImageSource,
      first_lossless_ms: p.firstLosslessMs,
      all_series_lossless_ms: p.allSeriesLosslessMs,
    }));
  }

  // The study never made it on screen (viewer.html's initialization catch): record which step
  // failed and report right away - a failed open is exactly the session worth seeing.
  markLoadFailed() {
    this._safe(() => {
      if (this.m.first_image_ms != null) return;
      this.m.failure_stage = this.m.ws_connect_ms == null ? "ws_connect" : this.m.metadata_ms == null ? "metadata" : "other";
      this._send("failed");
    });
  }

  _buildReport(reason) {
    const entry = this.studyStore.getEntry(this.studyUid);
    const seriesList = (entry && entry.seriesList) || [];
    const report = {
      session_id: this.sessionId,
      study_uid: this.studyUid,
      report_seq: this.reportSeq,
      report_reason: reason,
      session_started_at: Math.round(this.t0Epoch),
      viewer: this.viewer,
      client_version: this.clientVersion || null,
      render_mode: typeof resolveGpuRenderMode === "function" ? (resolveGpuRenderMode() ? "gpu" : "server") : null,
      perf_run: this.perfRun || null,
      t0_source: this.t0Source,
      open_source: this.openSource,
      reading_session: this.readingSession,
      cache_state: this._cacheState(),
      navigation_ms: this.t0Source === "navigation" ? 0 : this._sinceT0(0),
      viewer_visible_ms: this._viewerVisibleMs(),
      ...this.m,
      prior_metadata_ms: this.priorMetadataMs.length ? this.priorMetadataMs[0] : null,
      prior_metadata_count: this.priorMetadataMs.length,
      priors: this._priorReports(),
      image_renders: this.imageRenderSamples.length,
      image_render_p50_ms: ViewerMetrics._percentile(this.imageRenderSamples, 50),
      image_render_p95_ms: ViewerMetrics._percentile(this.imageRenderSamples, 95),
      image_render_max_ms: this.imageRenderSamples.length ? Math.round(Math.max(...this.imageRenderSamples)) : null,
      render_requests: this.renderRequests,
      render_rtt_p50_ms: ViewerMetrics._percentile(this.renderRttSamples, 50),
      render_rtt_p95_ms: ViewerMetrics._percentile(this.renderRttSamples, 95),
      server_render_p50_ms: ViewerMetrics._percentile(this.serverRenderSamples, 50),
      texture_requests: this.textureRequests,
      texture_rtt_max_ms: this.textureRttMax,
      interactive_queue_p50_ms: ViewerMetrics._percentile(this.interactiveQueueSamples, 50),
      interactive_queue_p95_ms: ViewerMetrics._percentile(this.interactiveQueueSamples, 95),
      prefetch_queue_p95_ms: ViewerMetrics._percentile(this.prefetchQueueSamples, 95),
      server_work_p50_ms: ViewerMetrics._percentile(this.serverWorkSamples, 50),
      texture_queue_max_ms: this.textureQueueMax,
      cancelled_requests: this.cancelledRequests,
      errors: [...this.errorCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map(([key, count]) => {
          const [action, code] = key.split("|");
          return { action, code, count };
        }),
      bytes_received: this.source ? this.source.bytesReceived : null,
      request_errors: this.requestErrors,
      ws_reconnects: this.wsReconnects,
      session_ms: this._sinceT0(),
      visible_ms: Math.round(this.visibleMs + (this._visibleSince != null ? performance.now() - this._visibleSince : 0)),
    };
    if (!entry || !entry.metadata) return report;

    const modalities = new Set();
    let instanceCount = 0;
    let imageCount = 0;
    let frameCount = 0;
    seriesList.forEach((s) => {
      if (s.modality) modalities.add(String(s.modality).toUpperCase());
      instanceCount += (s.instances || []).length;
      const images = getSeriesImageInstances(s);
      imageCount += images.length;
      frameCount += images.reduce((sum, i) => sum + getFrameCountForInstance(i), 0);
    });
    Object.assign(report, {
      modalities: [...modalities],
      // Real DICOM series, not seriesList entries (a split series is several entries, #667).
      series_count: new Set(seriesList.map((s) => s.seriesInstanceUID || s.id)).size,
      instance_count: instanceCount,
      image_count: imageCount,
      frame_count: frameCount,
      study_bytes: this.studyBytes != null ? this.studyBytes : null,
    });

    if (this.primarySeries && this.primarySeries.seriesInfo) {
      const shape = this._seriesShape(entry, this.primarySeries.seriesInfo);
      Object.assign(report, {
        primary_modality: shape.modality,
        primary_kind: shape.kind,
        primary_instances: shape.instances,
        primary_frames: shape.frames,
        primary_rows: shape.image_rows,
        primary_cols: shape.image_cols,
        primary_transfer_syntax: shape.transfer_syntax,
      });
      const st = this.seriesState.get(this.primarySeries.seriesIndex);
      report.primary_series_lossless_ms = st ? st.losslessMs : null;
    }

    report.series = seriesList.slice(0, ViewerMetrics.MAX_SERIES).map((seriesInfo, seriesIndex) => {
      const st = this.seriesState.get(seriesIndex) || {};
      const tex = this.texturesBySeriesUid.get(seriesInfo.seriesInstanceUID) || null;
      return {
        series_index: seriesIndex,
        ...this._seriesShape(entry, seriesInfo),
        lossless_ms: st.losslessMs != null ? st.losslessMs : null,
        lossless_fetch_ms: tex ? tex.fetchMs : null,
        lossless_bytes: tex ? tex.bytes : null,
        server_build_ms: tex ? tex.buildMs : null,
        lossless_from_cache: st.losslessMs != null ? !tex : null,
      };
    });
    return report;
  }

  _loadClientVersion() {
    if (this.clientVersion !== undefined) return;
    // deploy.sh stamps the portal's release version into viewer.html's <meta name="sb-version"> on upload (#590); empty
    // in an unstamped checkout.
    const meta = document.querySelector('meta[name="sb-version"]');
    this.clientVersion = (meta && meta.content) || null;
  }

  _send(reason, { keepalive = false } = {}) {
    this._safe(() => {
      if (reason !== "final" && this.reportSeq > 0) return; // one interim report per session
      if (this._timeoutHandle) {
        clearTimeout(this._timeoutHandle);
        this._timeoutHandle = null;
      }
      this.reportSeq += 1;
      this._loadClientVersion();
      const report = this._buildReport(reason);
      request("/metrics/viewer-session", { method: "POST", isApi: true, data: report, keepalive, logoutOnUnauthorized: false })
        .catch((error) => console.warn("[viewer-metrics] report not sent", error && error.message ? error.message : error));
    });
  }
}
