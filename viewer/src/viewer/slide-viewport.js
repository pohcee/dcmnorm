/**
 * DVSlideViewport - the whole slide viewport (docs/viewer.md): one slide in one camera, drawn from its tiles through the
 * pane's GpuTileLayer (tile-layer.js) into `.viewer-tile-canvas`. Only the tiles in view are fetched and decoded
 * (studies.wsiTile, one frame each), a coarser level is always drawn underneath, and a sparse level's holes are white.
 * The maths (levels, level choice, visible and missing tiles, camera) is slide-model.js's (DVSlideModel).
 *
 *   new SlideViewport({ controller, area, canvas, source, cache, layer })
 *       controller   the pane's ViewportController (its viewerToolMode, studyEntry, showLoadFailure)
 *       area         the pane's .viewport-area (input, size)
 *       canvas       the pane's .viewer-tile-canvas (shown by removing Bootstrap's .hidden; never CSS-filtered: the
 *                    tile layer windows and inverts in its shader)
 *       source       the StudySource (can("wsi"))
 *       cache        the document's TileCache (sharedCache(doc)); entries { gpuKey, layer, owner, bytes, level, window }
 *       layer        the pane's GpuTileLayer, shared with its tile mode (the pane owns it, disposes it and calls
 *                    _onLayerContextLost / _onLayerContextRestored), or null: the viewport makes and owns one
 *   open(seriesInfo, { slideView })  studies.wsiLayout -> DVSlideModel.buildSlide; the fitted camera (or slideView);
 *                                    requests the placeholder level. -> Promise<true>, false when closed meanwhile.
 *   close()                          cancels every request, drops this viewport's tiles (their textures released),
 *                                    unpins, hides the canvas, detaches its listeners
 *   destroy()                        close() and dispose of the tile layer if the viewport made it
 *   active, slide, camera, levelIndex, pinnedLevel, monochrome
 *   loading                          an open() is waiting for its layout (the slide is not shown yet)
 *   pendingSeries                    the series that open() is loading, while it loads (else null). A load that ends
 *                                    without opening it (closed, superseded, failed) clears that slide's measurements
 *                                    as a close of it would, unless another pane shows or loads it; a load that
 *                                    opens it with another base level clears those kept on its other levels the same way
 *   showLevel(indexOrNull)           pins the level and zooms to its own resolution (the level menu); null: automatic again
 *   setPinnedLevel(indexOrNull), setFocalPlane(i), setOpticalPath(i)   focalPlane, opticalPath: the selection
 *   centerOn(baseX, baseY)           the camera's centre moves there (scale, level and rotation kept)
 *   drawOverview(canvas[, {complete}]) the whole slide into `canvas` (the HUD's inset) from the tiles of the coarsest level
 *                                    that are cached already: nothing is requested. -> number of those tiles, or -1 when
 *                                    nothing could be drawn (no shared GPU context, the layer is gone, or the coarsest
 *                                    level has more than PLACEHOLDER_PRELOAD_MAX_TILES tiles)
 *   zoomTo("fit" | "1:1" | number), rotate(deg), flip("h" | "v"), resetView()
 *   setWindow(center, width)         monochrome only: one window for the whole slide, every level; (null, null) drops it
 *   setInvert(on), invert            the slide drawn inverted (in the tile layer's shader)
 *   getSlideView() / applySlideView(view)
 *       view = { centerX, centerY, scale, level: "auto" | index, focalPlane, opticalPath, rotation (degrees, clockwise),
 *                flipH, flipV }
 *   screenToBase([sx, sy]) / baseToScreen([x, y])   CSS px of the canvas <-> base-level pixels
 *   render()                         one draw on the next animation frame
 *   relayout()                       the pane changed size: the tiles the new view needs are requested, then a draw
 *   onChange(callback) -> unsubscribe   after every draw (HUD, measurement overlay)
 *   linkInfo                         { sop, columns, rows, pixelSpacingMm } of the base level (slide-link.js), or null
 *   applyLinkedCamera(camera)        another slide's view applied here (PaneLinkController, two slides in step): centre,
 *                                    scale and rotation; it is not reported back
 *
 * Every camera change the reader makes (input, centerOn, zoomTo, rotate, flip, showLevel, applySlideView, resetView) is
 * reported to the pane's link as controller._notifyLinkInteraction("slide-view", { alone }); `alone` is true while Alt is
 * held (the last input event's, or an Alt key still down): the slide moves by itself and the pair's offset follows.
 *
 * camera is DVSlideModel's: { centerX, centerY, scale (CSS px per base px), rotation (radians), flipH, flipV }.
 *
 * sharedCache(doc) is the document's TileCache; pinFor(cache, owner, keys) pins `owner`'s keys there, keeping every
 * other owner's (slide viewports and tile modes share the cache, and TileCache.pin alone replaces the pinned set).
 *
 * Requests. Every view change computes the needed tiles: the coarsest level's (all of them when it has at most
 * PLACEHOLDER_PRELOAD_MAX_TILES, else those in view) and the chosen level's in view, coarsest level first, then nearest
 * the view centre first. At most MAX_IN_FLIGHT_TILES are in flight; one no longer needed is cancelled
 * (source.cancel([requestId])). A tile's key is `${sop}:${frame}`. Arrivals go through layer.uploadAsync (it gunzips)
 * into the TileCache; each upload has its own GPU key, so a stale upload (its tile no longer wanted, or the slide closed)
 * is released by that key without touching a newer one. A tile whose decode or upload fails is outlined in its own
 * area (ERROR_COLOUR, over the coarser level underneath: never a silent blank), the status bar names the first one, and
 * it is requested again on the next view change. Only a layout that can't be read fails the whole slide.
 *
 * Drawing, in one camera: a white quad over the matrix; the placeholder levels coarsest first (cached tiles only);
 * white quads over the chosen level's missing cells; the chosen level's cached tiles. The tiles drawn are pinned in the
 * TileCache (per viewport: a document's cache pins the union of its viewports'). The level is chosen per device pixel
 * (camera.scale * devicePixelRatio), so a HiDPI screen gets the level its pixels can show. Monochrome: the window of the first
 * tile that arrives, whatever its level, holds for every tile until setWindow.
 *
 * Input: wheel (and pinch, ctrl+wheel) zooms about the pointer by Math.exp(-deltaY * 0.0015); a primary drag pans in
 * the pan tool, zooms about the press point in the zoom tool and sets the window in the window tool (monochrome).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVSlideViewport = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const MAX_IN_FLIGHT_TILES = 8;
  // At most this many tiles of one level are listed, requested or drawn for a view (a 4K screen at 1:1 shows about 150
  // 256 px tiles): a fine level zoomed far out gives way to a coarser one, else only the part about the centre is drawn.
  const MAX_VIEW_TILES = 1024;
  const WHEEL_ZOOM_RATE = 0.0015;
  const DRAG_ZOOM_RATE = 0.005;
  // Zoom limits: a quarter of the fitted scale out, 32 CSS px per base pixel in.
  const MIN_FIT_FRACTION = 0.25;
  const MAX_SCALE = 32;
  const WHITE = [255, 255, 255];
  const BACKGROUND = [0, 0, 0];
  // A tile that could not be shown is outlined in this colour (tile mode's failed-cell colour), ERROR_EDGE_CSS_PX wide.
  const ERROR_COLOUR = [128, 0, 0];
  const ERROR_EDGE_CSS_PX = 3;

  const model = () => globalThis.DVSlideModel;
  const isCancelled = (error) => !!(error && (error.code === "CANCELLED" || error.name === "AbortError"));

  // ---- the document's tile cache ----

  const CACHES = new WeakMap();

  /** The document's TileCache: an evicted entry's texture is released from the layer that holds it. */
  function sharedCache(doc) {
    let cache = CACHES.get(doc);
    if (!cache) {
      cache = new globalThis.DVTileLayer.TileCache({
        onEvict: (key, value) => {
          if (!value) return;
          if (value.layer) value.layer.release(value.gpuKey);
          if (value.owner) value.owner._ownKeys.delete(key);
        },
      });
      cache._pinsByOwner = new Map();
      CACHES.set(doc, cache);
    }
    return cache;
  }

  // TileCache.pin replaces the pinned set: with several viewports on one cache (slide viewports and tile modes), each one's
  // set is kept and the union pinned.
  function pinFor(cache, owner, keys) {
    if (!cache._pinsByOwner) cache._pinsByOwner = new Map();
    if (keys && keys.length) cache._pinsByOwner.set(owner, keys);
    else cache._pinsByOwner.delete(owner);
    const all = [];
    for (const list of cache._pinsByOwner.values()) for (const key of list) all.push(key);
    cache.pin(all);
  }

  let viewportSeq = 0;
  let uploadSeq = 0;

  class SlideViewport {
    constructor({ controller, area, canvas, source, cache, layer = null }) {
      this.controller = controller;
      this.area = area;
      this.canvas = canvas;
      this.source = source;
      this.cache = cache;
      this.win = (canvas && canvas.ownerDocument && canvas.ownerDocument.defaultView) || globalThis;
      this._id = ++viewportSeq;
      this._ownKeys = new Set(); // this viewport's cache keys
      this._layer = layer;
      this._ownsLayer = false;
      this._listeners = new Set();
      this._uploading = 0; // uploadAsync calls under way (across closes: a stale one releases its own texture)
      this._resetState();
      this._generation = 0;
      this._cancelled = 0;
      this._onWheel = (event) => this._handleWheel(event);
      this._onMouseDown = (event) => this._handleMouseDown(event);
      this._onMouseMove = (event) => this._handleMouseMove(event);
      this._onMouseUp = () => this._endDrag();
      // Alt held: this slide moves alone (two slides in step). Kept from every input event and the Alt key itself.
      this._altHeld = false;
      this._onAltKey = (event) => {
        if (event.key === "Alt") this._altHeld = event.type === "keydown";
      };
      this._onWinBlur = () => {
        this._altHeld = false;
      };
      this._applyingLinked = false;
    }

    _resetState() {
      this._active = false;
      this._slide = null;
      this._camera = null;
      this._pinned = null;
      this._focalPlane = 0;
      this._opticalPath = 0;
      this._window = null;
      this._invert = false;
      this._firstWindow = null;
      this._firstKey = null;
      this._lastDrawWindow = null;
      this._inflight = new Map(); // tile key -> { requestId, item }
      this._queue = [];
      this._layoutRequestId = null;
      this._loading = false;
      this._pendingSeries = null;
      this._pendingStudy = null;
      this._askedAgain = new Set(); // keys of tiles asked for once more after somebody else cancelled the request
      this._errors = new Map(); // tile key -> message: tiles that could not be shown (marked, tried again on a view change)
      this._errorReported = false; // the status bar names the first failed tile of this slide only
      this._errorStatus = null; // the status text that report wrote
      this._failedRects = [];
      this._drag = null;
      this._raf = 0;
      this._study = null;
      this._overlayKey = null;
    }

    get active() { return this._active; }
    get loading() { return !!this._loading; }
    get isDragged() { return !!this._drag; }
    // Something of the slide is on the screen: its first draw is done (finer tiles may follow).
    get hasDrawn() { return this._active && this._drawn; }
    // Every tile in view is on the screen.
    get isDrawn() { return this._active && this._drawn && !this._queue.length && !this._inflight.size && !this._errors.size; }
    get pendingSeries() { return this._pendingSeries; }
    get slide() { return this._slide; }
    get camera() { return this._camera ? { ...this._camera } : null; }
    get pinnedLevel() { return this._pinned; }
    /** The window in use on a monochrome slide ({ center, width }): the user's, else the first tile's; null otherwise. */
    get window() {
      const w = this.monochrome ? this._window || this._firstWindow : null;
      return w ? { ...w } : null;
    }
    /** Whether the slide is drawn inverted (the tile layer's shader inverts; on a colour slide too). */
    get invert() { return this._invert; }
    /** Whether the whole slide is fitted to the pane and centred (as it is turned and flipped): what zoomTo("fit") gives. */
    get isFitted() {
      if (!this._active || !this._slide || !this._camera) return true;
      const c = this._camera;
      const size = this._cssSize();
      const fit = model().fitCamera(this._slide, size.width, size.height, this._camera.rotation);
      const halfPx = 0.5 / (c.scale > 0 ? c.scale : 1); // half a CSS pixel, in base pixels
      return Math.abs(c.scale - fit.scale) <= fit.scale * 0.005
        && Math.abs(c.centerX - fit.centerX) <= halfPx && Math.abs(c.centerY - fit.centerY) <= halfPx;
    }
    /** Whether the view is what resetView gives: fitted to the pane, no rotation, flips, pinned level, window or invert. */
    get isDefaultView() {
      if (!this._active || !this._slide || !this._camera) return true;
      const c = this._camera;
      const turn = ((c.rotation || 0) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
      const unturned = turn < 1e-6 || 2 * Math.PI - turn < 1e-6;
      return this._pinned == null && !this._window && !this._invert && unturned && !c.flipH && !c.flipV && this.isFitted;
    }
    get focalPlane() { return this._focalPlane; }
    get opticalPath() { return this._opticalPath; }
    get monochrome() { return !!(this._slide && this._slide.base && this._slide.base.monochrome); }
    /** The camera scale of 1:1 (one base-level pixel per device pixel), what zoomTo("1:1") sets. */
    get nativeScale() { return 1 / this._dpr(); }
    /** The zoom as a multiple of 1:1 (1 is 100%), or null when no slide is open. */
    get nativeMultiple() { return this._active && this._camera ? this._camera.scale / this.nativeScale : null; }
    /** The level drawn: the coarsest whose pixels are no larger than a DEVICE pixel (camera.scale is per CSS px), or the pin. */
    get levelIndex() {
      if (!this._slide) return null;
      const M = model();
      const slide = this._slide;
      const chosen = M.chooseLevel(slide, this._camera.scale * this._dpr(), this._pinned, this._focalPlane, this._opticalPath);
      // A pinned (or only) level with more tiles in view than the screen can show: the finest coarser level that fits.
      const size = this._cssSize();
      const view = M.viewRect(this._camera, size.width, size.height);
      if (M.viewCellCount(slide.levels[chosen], view) <= MAX_VIEW_TILES) return chosen;
      for (let i = chosen + 1; i < slide.levels.length; i++) {
        const level = slide.levels[i];
        if (this._focalPlane >= (level.focalPlanes || 1) || this._opticalPath >= (level.opticalPaths || 1)) continue;
        if (M.viewCellCount(level, view) <= MAX_VIEW_TILES) return i;
      }
      return chosen;
    }

    async open(seriesInfo, { slideView = null } = {}) {
      if (this._active || this._layoutRequestId || this._loading) this.close();
      const generation = ++this._generation;
      const instance = ((seriesInfo && seriesInfo.instances) || []).find((inst) => inst && inst.studyInstanceUID);
      const studyUid = (instance && instance.studyInstanceUID) || (this.controller && this.controller.studyEntry && this.controller.studyEntry.studyInstanceUID);
      const request = this.source.wsRequest("studies.wsiLayout", { studyInstanceUID: studyUid, seriesInstanceUID: seriesInfo.seriesInstanceUID });
      this._layoutRequestId = request.requestId || null;
      this._loading = true;
      this._pendingSeries = seriesInfo;
      this._pendingStudy = studyUid;
      let slide;
      try {
        let answer;
        try {
          answer = await request;
        } finally {
          if (generation === this._generation) {
            this._layoutRequestId = null;
            this._loading = false;
          }
        }
        if (generation !== this._generation) return false; // close() cleared the pending slide's measurements
        slide = model().buildSlide(answer && answer.layout, { warn: (message) => console.warn(message) });
        if (!slide.levels.length) throw new Error("No slide image in this series");
      } catch (error) {
        if (generation === this._generation) {
          this._clearMeasurements();
          this._pendingSeries = null;
          this._pendingStudy = null;
        }
        throw error;
      }
      // The layout may make another level the base (a larger one added since another pane opened the slide): the
      // measurements kept on the old base for this load go unless another pane still holds it.
      this._clearPendingMeasurements(slide.base && slide.base.sop);
      this._pendingSeries = null;
      this._pendingStudy = null;
      this._study = studyUid;
      this._slide = slide;
      this._ensureLayer();
      this.canvas.classList.remove("hidden");
      this._active = true;
      this._drawn = false;
      this._attach();
      const size = this._cssSize();
      this._camera = model().fitCamera(slide, size.width, size.height);
      if (slideView) this.applySlideView(slideView);
      else this._viewChanged();
      return true;
    }

    close() {
      this._generation++;
      this._clearMeasurements();
      if (this._layoutRequestId) this.source.cancel([this._layoutRequestId]);
      const ids = [...this._inflight.values()].map((r) => r.requestId).filter(Boolean);
      if (ids.length) this.source.cancel(ids);
      if (this._raf) this.win.cancelAnimationFrame(this._raf);
      this._endDrag();
      this._detach();
      if (this.cache) {
        pinFor(this.cache, this, []);
        for (const key of [...this._ownKeys]) this.cache.delete(key);
      }
      this._ownKeys.clear();
      if (this.canvas) this.canvas.classList.add("hidden");
      this._resetState();
      const waiters = this._idleWaiters || [];
      this._idleWaiters = [];
      for (const resolve of waiters) resolve();
    }

    // The slide's measurements live as long as the slide is open (never saved). A load that ends without opening its
    // slide clears them too: another pane may have closed that slide, keeping them only because this one was loading it.
    // Its base level is not known before the layout, so every instance of the slide's series is cleared.
    _clearMeasurements() {
      const overlay = this.controller && this.controller.measureOverlay;
      if (!overlay) return;
      if (this._slide && this._slide.base) {
        overlay.clearSlide(this._study, this._slide.base.sop);
        return;
      }
      this._clearPendingMeasurements(null);
    }

    // clearSlide for every instance of the series being loaded but `keepSop` (the base it opened with, if any).
    _clearPendingMeasurements(keepSop) {
      const overlay = this.controller && this.controller.measureOverlay;
      const series = this._pendingSeries;
      if (!overlay || !series) return;
      const g = series.slide;
      const instances = g ? [...(g.levels || []), ...(g.members || []), g.label, g.overview] : series.instances || [];
      const sops = new Set(instances.map((inst) => inst && inst.sopInstanceUID).filter(Boolean));
      sops.delete(keepSop);
      for (const sop of sops) overlay.clearSlide(this._pendingStudy, sop);
    }

    destroy() {
      this.close();
      if (this._layer && this._ownsLayer) this._layer.dispose();
      this._layer = null;
      this._listeners.clear();
    }

    _ensureLayer() {
      if (this._layer && !this._layer.disposed) return this._layer;
      const layer = new globalThis.DVTileLayer.GpuTileLayer(this.canvas);
      layer.onContextLost = () => this._onLayerContextLost();
      layer.onContextRestored = () => this._onLayerContextRestored();
      this._layer = layer;
      this._ownsLayer = true;
      return layer;
    }

    // Every texture went with the context: forget this viewport's tiles, and fetch what is in view again once it is back.
    _onLayerContextLost() {
      for (const key of [...this._ownKeys]) this.cache.delete(key);
      this._ownKeys.clear();
    }

    _onLayerContextRestored() {
      this._viewChanged();
    }

    _attach() {
      this.area.addEventListener("wheel", this._onWheel, { passive: false });
      this.area.addEventListener("mousedown", this._onMouseDown);
      this.win.addEventListener("keydown", this._onAltKey, true);
      this.win.addEventListener("keyup", this._onAltKey, true);
      this.win.addEventListener("blur", this._onWinBlur);
    }

    _detach() {
      this._altHeld = false;
      if (this.win) {
        this.win.removeEventListener("keydown", this._onAltKey, true);
        this.win.removeEventListener("keyup", this._onAltKey, true);
        this.win.removeEventListener("blur", this._onWinBlur);
      }
      if (!this.area) return;
      this.area.removeEventListener("wheel", this._onWheel, { passive: false });
      this.area.removeEventListener("mousedown", this._onMouseDown);
    }

    // ---- view ----

    _cssSize() {
      const el = this.area || this.canvas;
      return { width: Math.max(1, el.clientWidth || 0), height: Math.max(1, el.clientHeight || 0) };
    }

    _dpr() {
      return Number(this.win.devicePixelRatio) > 0 ? Number(this.win.devicePixelRatio) : 1;
    }

    _clampScale(scale) {
      const size = this._cssSize();
      const fit = model().fitCamera(this._slide, size.width, size.height, this._camera.rotation).scale;
      return Math.min(MAX_SCALE, Math.max(fit * MIN_FIT_FRACTION, scale));
    }

    _setCamera(camera) {
      this._camera = { ...camera, scale: this._clampScale(camera.scale) };
      this._viewChanged();
      this._cameraMoved();
    }

    // The reader moved the view: the pane's link hears of it (not while a linked view is being applied here).
    _cameraMoved() {
      if (this._applyingLinked || !this._active) return;
      const c = this.controller;
      if (c && typeof c._notifyLinkInteraction === "function") c._notifyLinkInteraction("slide-view", { alone: !!this._altHeld });
    }

    /** The base level as the link of two slides sees it (slide-link.js), or null when no slide is open. */
    get linkInfo() {
      const slide = this._active ? this._slide : null;
      if (!slide || !slide.base) return null;
      return { sop: slide.base.sop, columns: slide.base.columns, rows: slide.base.rows, pixelSpacingMm: slide.pixelSpacingMm || null };
    }

    /** Another slide's view, mapped by the link: centre, scale and rotation (flips are this slide's own). Not reported back. */
    applyLinkedCamera(camera) {
      if (!this._active || !camera) return;
      const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
      const c = this._camera;
      const scale = num(camera.scale, c.scale);
      this._applyingLinked = true;
      try {
        this._setCamera({
          ...c,
          centerX: num(camera.centerX, c.centerX),
          centerY: num(camera.centerY, c.centerY),
          scale: scale > 0 ? scale : c.scale,
          rotation: num(camera.rotation, c.rotation || 0),
        });
      } finally {
        this._applyingLinked = false;
      }
    }

    // The pane was resized: the camera keeps its centre and scale, and the view rect it now covers is requested.
    relayout() {
      this._viewChanged();
    }

    _viewChanged() {
      if (!this._active) return;
      this._updateRequests();
      this.render();
    }

    setPinnedLevel(index) {
      if (!this._active) return;
      this._pinned = index == null || !this._slide.levels[index] ? null : Number(index);
      this._viewChanged();
    }

    // The reader's choice of a level: pinned, and shown at its own resolution (one of its pixels per device pixel) about
    // the same centre, so the choice is seen. A level coarser than the fitted view needs shows the whole slide, fitted.
    // null: back to the automatic choice, the view as it is.
    showLevel(index) {
      if (!this._active) return;
      const level = index == null ? null : this._slide.levels[index];
      this._pinned = level ? Number(index) : null;
      if (!level) return this._viewChanged();
      const size = this._cssSize();
      const fit = model().fitCamera(this._slide, size.width, size.height, this._camera.rotation).scale;
      const scale = this.nativeScale / level.scaleX;
      this.zoomTo(scale > fit ? scale : "fit");
    }

    setFocalPlane(i) {
      if (!this._active) return;
      const n = Number(i) || 0;
      this._focalPlane = Math.max(0, Math.min((this._slide.focalPlanes || 1) - 1, n));
      this._viewChanged();
    }

    setOpticalPath(i) {
      if (!this._active) return;
      const n = Number(i) || 0;
      this._opticalPath = Math.max(0, Math.min((this._slide.base.opticalPaths || 1) - 1, n));
      this._viewChanged();
    }

    centerOn(x, y) {
      if (!this._active || !Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return;
      this._setCamera({ ...this._camera, centerX: Number(x), centerY: Number(y) });
    }

    zoomTo(target) {
      if (!this._active) return;
      const size = this._cssSize();
      if (target === "fit") {
        const fit = model().fitCamera(this._slide, size.width, size.height, this._camera.rotation);
        this._setCamera({ ...this._camera, centerX: fit.centerX, centerY: fit.centerY, scale: fit.scale });
      } else {
        const scale = target === "1:1" ? this.nativeScale : Number(target);
        if (!(scale > 0)) return;
        this._setCamera({ ...this._camera, scale });
      }
    }

    rotate(deg) {
      if (!this._active) return;
      this._setCamera({ ...this._camera, rotation: (this._camera.rotation || 0) + ((Number(deg) || 0) * Math.PI) / 180 });
    }

    flip(axis) {
      if (!this._active) return;
      if (axis === "h") this._setCamera({ ...this._camera, flipH: !this._camera.flipH });
      else if (axis === "v") this._setCamera({ ...this._camera, flipV: !this._camera.flipV });
    }

    resetView() {
      if (!this._active) return;
      const size = this._cssSize();
      this._pinned = null;
      this._window = null;
      this._invert = false;
      this._camera = model().fitCamera(this._slide, size.width, size.height);
      this._viewChanged();
      this._cameraMoved();
    }

    /** setWindow(null, null) drops the user's window: the first tile's holds again (Default, Auto). */
    setWindow(center, width) {
      if (!this._active || !this.monochrome) return;
      if (center == null && width == null) {
        this._window = null;
        this.render();
        return;
      }
      const c = Number(center);
      const w = Number(width);
      if (!Number.isFinite(c) || !(w > 0)) return;
      this._window = { center: c, width: w };
      this.render();
    }

    setInvert(on) {
      if (!this._active) return;
      this._invert = !!on;
      this.render();
    }

    getSlideView() {
      if (!this._active) return null;
      const c = this._camera;
      return {
        centerX: c.centerX,
        centerY: c.centerY,
        scale: c.scale,
        level: this._pinned == null ? "auto" : this._pinned,
        focalPlane: this._focalPlane,
        opticalPath: this._opticalPath,
        rotation: ((c.rotation || 0) * 180) / Math.PI,
        flipH: !!c.flipH,
        flipV: !!c.flipV,
      };
    }

    applySlideView(view) {
      if (!this._active || !view) return;
      const c = this._camera;
      const num = (v, fallback) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : fallback);
      const level = view.level;
      this._pinned = level == null || level === "auto" || !this._slide.levels[Number(level)] ? null : Number(level);
      this._focalPlane = Math.max(0, Math.min((this._slide.focalPlanes || 1) - 1, num(view.focalPlane, this._focalPlane)));
      this._opticalPath = Math.max(0, Math.min((this._slide.base.opticalPaths || 1) - 1, num(view.opticalPath, this._opticalPath)));
      const scale = num(view.scale, c.scale);
      this._setCamera({
        centerX: num(view.centerX, c.centerX),
        centerY: num(view.centerY, c.centerY),
        scale: scale > 0 ? scale : c.scale,
        rotation: view.rotation == null ? c.rotation : (num(view.rotation, 0) * Math.PI) / 180,
        flipH: view.flipH == null ? c.flipH : !!view.flipH,
        flipV: view.flipV == null ? c.flipV : !!view.flipV,
      });
    }

    screenToBase(point) {
      const size = this._cssSize();
      return model().screenToBase(this._camera, point, size.width, size.height);
    }

    baseToScreen(point) {
      const size = this._cssSize();
      return model().baseToScreen(this._camera, point, size.width, size.height);
    }

    onChange(callback) {
      if (typeof callback !== "function") return () => {};
      this._listeners.add(callback);
      return () => this._listeners.delete(callback);
    }

    // ---- requests ----

    _tileKey(sop, frame) {
      return `${sop}:${frame}`;
    }

    _cacheKey(tileKey) {
      return `slide${this._id}/${tileKey}`;
    }

    // Tiles a level has on the current focal plane and optical path, without listing them.
    _tileCount(level) {
      if (level.sparse) {
        const list = level.sparse.byPlanePath[`${this._focalPlane}|${this._opticalPath}`];
        return list ? list.length : 0;
      }
      return model().tilesAcross(level) * model().tilesDown(level);
    }

    // A failed tile still needed is queued again here: it is tried again whenever the view changes (and so when it comes
    // back into view), never in a loop of its own.
    _updateRequests() {
      if (!this._active) return;
      const M = model();
      const slide = this._slide;
      const size = this._cssSize();
      const view = M.viewRect(this._camera, size.width, size.height);
      const chosen = this.levelIndex;
      const coarsest = slide.levels.length - 1;
      const cx = this._camera.centerX;
      const cy = this._camera.centerY;
      const needed = [];
      const seen = new Set();
      const add = (levelIndex, tiles) => {
        const level = slide.levels[levelIndex];
        for (const t of tiles) {
          const key = this._tileKey(level.sop, t.frame);
          if (seen.has(key)) continue;
          seen.add(key);
          const dx = t.baseRect.x + t.baseRect.w / 2 - cx;
          const dy = t.baseRect.y + t.baseRect.h / 2 - cy;
          needed.push({ key, level: levelIndex, sop: level.sop, frame: t.frame, distance: dx * dx + dy * dy });
        }
      };
      const whole = { x: 0, y: 0, w: slide.base.columns, h: slide.base.rows };
      const preloadAll = this._tileCount(slide.levels[coarsest]) <= M.PLACEHOLDER_PRELOAD_MAX_TILES;
      add(coarsest, preloadAll ? M.visibleTiles(slide, coarsest, whole, this._focalPlane, this._opticalPath) : this._viewTiles(coarsest, view));
      if (chosen !== coarsest) add(chosen, this._viewTiles(chosen, view));
      needed.sort((a, b) => (b.level - a.level) || (a.distance - b.distance));
      // A tile in flight that the view no longer needs is cancelled.
      const cancel = [];
      for (const [key, request] of this._inflight) {
        if (seen.has(key)) continue;
        this._inflight.delete(key);
        this._askedAgain.delete(key);
        if (request.requestId) cancel.push(request.requestId);
        this._cancelled++;
      }
      if (cancel.length) this.source.cancel(cancel);
      this._queue = needed.filter((item) => !this._inflight.has(item.key) && !this.cache.has(this._cacheKey(item.key)));
      this._pump();
    }

    _pump() {
      while (this._active && this._inflight.size < MAX_IN_FLIGHT_TILES && this._queue.length) {
        const item = this._queue.shift();
        if (this._inflight.has(item.key) || this.cache.has(this._cacheKey(item.key))) continue;
        this._request(item);
      }
      this._checkIdle();
    }

    _request(item) {
      const generation = this._generation;
      const promise = this.source.wsRequest("studies.wsiTile", { studyInstanceUID: this._study, sopInstanceUID: item.sop, frameIndex: item.frame });
      const request = { requestId: promise.requestId || null, item };
      this._inflight.set(item.key, request);
      const current = () => generation === this._generation && this._inflight.get(item.key) === request;
      const settle = () => {
        if (this._inflight.get(item.key) === request) this._inflight.delete(item.key);
        if (generation === this._generation) this._pump();
      };
      promise.then(
        async (response) => {
          if (!current()) return settle(); // dropped before it arrived: nothing was uploaded
          const layer = this._layer;
          const gpuKey = `${this._cacheKey(item.key)}#${++uploadSeq}`;
          let bytes;
          this._uploading++;
          try {
            bytes = await layer.uploadAsync(gpuKey, response);
          } catch (error) {
            layer.release(gpuKey);
            if (!current() || (error && error.rendererDisposed)) return settle();
            settle();
            return this._tileFailed(item, error);
          } finally {
            this._uploading--;
          }
          // release(key) does not stop an upload in flight: an upload no longer wanted is released here, by its own key.
          if (!current()) {
            layer.release(gpuKey);
            return settle();
          }
          const cacheKey = this._cacheKey(item.key);
          if (this.cache.has(cacheKey)) {
            layer.release(gpuKey);
          } else {
            const meta = (response && response.texture) || {};
            const tileWindow = meta.defaultWindowCenter != null && meta.defaultWindowWidth != null ? { center: Number(meta.defaultWindowCenter), width: Number(meta.defaultWindowWidth) } : null;
            if (tileWindow && !this._firstWindow) {
              this._firstWindow = tileWindow;
              this._firstKey = cacheKey;
            }
            this._ownKeys.add(cacheKey);
            this.cache.set(cacheKey, { gpuKey, layer, owner: this, bytes, level: item.level, window: tileWindow }, bytes);
          }
          this._askedAgain.delete(item.key);
          this._tileRecovered(item.key);
          settle();
          this.render();
        },
        (error) => {
          const wanted = current();
          settle();
          if (!wanted) return;
          // Cancelled, and not by this viewport: the tile is still in view. Asked for once more; cancelled again, it failed.
          if (isCancelled(error) && !this._askedAgain.has(item.key)) {
            this._askedAgain.add(item.key);
            this._queue.unshift(item);
            this._pump();
            return;
          }
          this._askedAgain.delete(item.key);
          this._tileFailed(item, error);
        }
      );
    }

    // A tile that can't be shown is outlined in its own area (never a silent blank, and the rest of the slide stays) and
    // tried again on the next view change; the status bar names the first one. Only a layout that can't be read fails the
    // whole slide (the controller's _openSlide).
    _tileFailed(item, error) {
      if (!this._active) return;
      const message = (error && error.message) || String(error || "failed");
      if (!this._errors.has(item.key)) console.warn("[slide-viewport] a tile could not be shown", item.key, error);
      this._errors.set(item.key, message);
      if (!this._errorReported) {
        this._errorReported = true;
        this._errorStatus = t("A slide tile could not be shown (it is outlined and tried again when the view changes): {reason}", { reason: message });
        if (typeof DV.setStatusText === "function") DV.setStatusText(this._errorStatus, this);
      }
      this.render();
    }

    // A tile shown: no longer failed. Once no failed tile is left, the status this viewport wrote goes (only if it is still
    // the status bar's) and the next failure is reported again.
    _tileRecovered(key) {
      if (!this._errors.delete(key) || this._errors.size || !this._errorReported) return;
      this._errorReported = false;
      if (typeof DV.clearStatusTextOf === "function") DV.clearStatusTextOf(this);
      this._errorStatus = null;
    }

    _checkIdle() {
      if (this._queue.length || this._inflight.size || !this._idleWaiters || !this._idleWaiters.length) return;
      const waiters = this._idleWaiters;
      this._idleWaiters = [];
      this._draw();
      for (const resolve of waiters) resolve();
    }

    // The tiles of level `levelIndex` the base-px rect `view` shows, at most MAX_VIEW_TILES: the view's cells are bounded
    // (boundedView) and so are the frames stacked on them (a sparse level's).
    _viewTiles(levelIndex, view) {
      const level = this._slide.levels[levelIndex];
      return model().visibleTiles(this._slide, levelIndex, model().boundedView(level, view, MAX_VIEW_TILES), this._focalPlane, this._opticalPath, MAX_VIEW_TILES);
    }

    // ---- drawing ----

    render() {
      if (!this._active || this._raf) return;
      this._raf = this.win.requestAnimationFrame(() => {
        this._raf = 0;
        this._draw();
      });
    }

    _draw() {
      if (!this._active || !this._layer) return;
      const M = model();
      const T = globalThis.DVTileLayer;
      const slide = this._slide;
      const size = this._cssSize();
      const dpr = this._dpr();
      const width = Math.max(1, Math.round(size.width * dpr));
      const height = Math.max(1, Math.round(size.height * dpr));
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      const c = this._camera;
      const view = {
        centerX: c.centerX, centerY: c.centerY, scale: c.scale * dpr, rotation: ((c.rotation || 0) * 180) / Math.PI,
        flipH: !!c.flipH, flipV: !!c.flipV, canvasWidth: width, canvasHeight: height,
      };
      const rect = M.viewRect(c, size.width, size.height);
      const chosen = this.levelIndex;
      const quads = [{ fill: WHITE, matrix: T.quadMatrix({ x: 0, y: 0, w: slide.base.columns, h: slide.base.rows }, view), uv: [1, 1] }];
      const drawn = [];
      const failed = [];
      // A failed tile: an outline over its area, whatever coarser level shows through underneath. Pushed right after its
      // own level's tiles, so a finer level's tiles drawn later cover the outline of a failed coarser (fallback) tile.
      const outline = (r) => {
        const e = Math.min(ERROR_EDGE_CSS_PX / c.scale, r.w / 2, r.h / 2);
        for (const edge of [{ x: r.x, y: r.y, w: r.w, h: e }, { x: r.x, y: r.y + r.h - e, w: r.w, h: e }, { x: r.x, y: r.y, w: e, h: r.h }, { x: r.x + r.w - e, y: r.y, w: e, h: r.h }]) {
          quads.push({ fill: ERROR_COLOUR, matrix: T.quadMatrix(edge, view), uv: [1, 1] });
        }
      };
      const addLevel = (levelIndex) => {
        const level = slide.levels[levelIndex];
        const levelFailed = [];
        for (const t of this._viewTiles(levelIndex, rect)) {
          const tileKey = this._tileKey(level.sop, t.frame);
          const key = this._cacheKey(tileKey);
          const entry = this.cache.get(key);
          if (!entry) {
            if (this._errors.has(tileKey)) levelFailed.push(t.baseRect);
            continue;
          }
          quads.push({ key: entry.gpuKey, matrix: T.quadMatrix(t.baseRect, view), uv: t.uv });
          drawn.push(key);
        }
        levelFailed.forEach(outline);
        failed.push(...levelFailed);
      };
      for (const levelIndex of M.placeholderLevels(slide, chosen)) addLevel(levelIndex);
      for (const cell of M.missingCells(slide, chosen, M.boundedView(slide.levels[chosen], rect, MAX_VIEW_TILES), this._focalPlane, this._opticalPath)) {
        quads.push({ fill: WHITE, matrix: T.quadMatrix(cell.baseRect, view), uv: [1, 1] });
      }
      addLevel(chosen);
      this._failedRects = failed.map((r) => ({ ...r }));
      pinFor(this.cache, this, drawn);
      const drawWindow = this.monochrome ? this._window || this._firstWindow : null;
      this._layer.draw({
        quads,
        windowCenter: drawWindow ? drawWindow.center : null,
        windowWidth: drawWindow ? drawWindow.width : null,
        invert: this._invert,
        background: BACKGROUND,
      });
      this._lastDrawWindow = drawWindow ? { ...drawWindow } : null;
      this._drawn = true;
      // The measurements follow the camera: redrawn when it (or the pane) changed, or while there is something to draw.
      const overlay = this.controller && this.controller.measureOverlay;
      const camKey = `${JSON.stringify(this._camera)}|${size.width}x${size.height}`;
      const moved = camKey !== this._overlayKey;
      this._overlayKey = camKey;
      if (overlay && (moved || overlay.pending || overlay.drag || overlay.hasSlideRecords())) overlay.render();
      for (const callback of [...this._listeners]) {
        try {
          callback(this);
        } catch (error) {
          console.warn("[slide-viewport] change listener failed", error);
        }
      }
    }

    // The overview inset: the matrix fitted into `canvas` (its own pixel size), white under the missing, then the coarsest
    // level's tiles that are in the cache. Only cache.get: a tile that is not here yet is not requested for the inset (the
    // viewport already preloads that level), the inset is drawn again as the viewport draws.
    drawOverview(canvas, { complete = false } = {}) {
      if (!this._active || !this._layer || !canvas) return -1;
      const M = model();
      const T = globalThis.DVTileLayer;
      const slide = this._slide;
      const width = Math.max(1, canvas.width);
      const height = Math.max(1, canvas.height);
      const scale = Math.min(width / slide.base.columns, height / slide.base.rows);
      const view = { centerX: slide.base.columns / 2, centerY: slide.base.rows / 2, scale, rotation: 0, flipH: false, flipV: false, canvasWidth: width, canvasHeight: height };
      const quads = [{ fill: WHITE, matrix: T.quadMatrix({ x: 0, y: 0, w: slide.base.columns, h: slide.base.rows }, view), uv: [1, 1] }];
      const coarsest = slide.levels.length - 1;
      const level = slide.levels[coarsest];
      // A coarsest level with more tiles than the placeholder preload covers is not preloaded either: the inset would only
      // list every one of its tiles to find the few cached ones.
      if (this._tileCount(level) > M.PLACEHOLDER_PRELOAD_MAX_TILES) return -1;
      const whole = { x: 0, y: 0, w: slide.base.columns, h: slide.base.rows };
      let tiles = 0;
      for (const t of M.visibleTiles(slide, coarsest, whole, this._focalPlane, this._opticalPath)) {
        const cacheKey = this._cacheKey(this._tileKey(level.sop, t.frame));
        const entry = this.cache.has(cacheKey) ? this.cache.get(cacheKey) : null;
        if (!entry || entry.layer !== this._layer) continue;
        quads.push({ key: entry.gpuKey, matrix: T.quadMatrix(t.baseRect, view), uv: t.uv });
        tiles++;
      }
      // `complete`: only when every tile of that level is in the cache (a snapshot must not show holes).
      if (complete && tiles < this._tileCount(level)) return -1;
      const drawWindow = this.monochrome ? this._window || this._firstWindow : null;
      const ok = this._layer.draw({
        quads, target: canvas, windowCenter: drawWindow ? drawWindow.center : null, windowWidth: drawWindow ? drawWindow.width : null, invert: this._invert, background: BACKGROUND,
      });
      return ok ? tiles : -1;
    }

    // ---- input ----

    _pointer(event) {
      const r = DV.ownRect(this.canvas);
      const at = DV.ownPoint(event, this.win.document);
      return [at.x - r.left, at.y - r.top];
    }

    _handleWheel(event) {
      if (!this._active) return;
      event.preventDefault();
      this._altHeld = !!event.altKey;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this._cssSize().height : 1;
      this._zoomAbout(Math.exp(-(Number(event.deltaY) || 0) * unit * WHEEL_ZOOM_RATE), this._pointer(event));
    }

    _zoomAbout(factor, point) {
      const size = this._cssSize();
      const scale = this._clampScale(this._camera.scale * factor);
      this._setCamera(model().zoomAbout(this._camera, scale / this._camera.scale, point, size.width, size.height));
    }

    // Two fingers (ViewportController.touchPinch) moved from `from` to `to` ({clientX, clientY} of the window): the slide
    // follows their middle and zooms by `ratio` about it.
    touchPinch(from, to, ratio) {
      if (!this._active) return;
      const a = DV.ownPoint(from, this.win.document);
      const b = DV.ownPoint(to, this.win.document);
      const size = this._cssSize();
      let camera = model().panBy(this._camera, b.x - a.x, b.y - a.y);
      const scale = this._clampScale(camera.scale * (ratio > 0 ? ratio : 1));
      if (scale !== camera.scale) camera = model().zoomAbout(camera, scale / camera.scale, this._pointer(to), size.width, size.height);
      this._setCamera(camera);
    }

    _handleMouseDown(event) {
      if (!this._active) return;
      // Another button than the left one only with a tool of the host's config (ViewportController._mouseButtonMode).
      const c = this.controller;
      const given = event.button !== 0 && c && c._mouseButtonMode ? c._mouseButtonMode(event.button) : null;
      if (event.button !== 0 && !given) return;
      const mode = given || (c ? c.viewerToolMode : "pan");
      if (mode !== "pan" && mode !== "zoom" && !(mode === "window" && this.monochrome)) return;
      const startWindow = this._window || this._firstWindow;
      if (mode === "window" && !startWindow) return;
      event.preventDefault();
      this._altHeld = !!event.altKey;
      const { x, y } = DV.ownPoint(event, this.win.document);
      this._drag = { mode, x, y, start: this._pointer(event), startX: x, startY: y, window: startWindow };
      this.win.addEventListener("mousemove", this._onMouseMove);
      this.win.addEventListener("mouseup", this._onMouseUp);
    }

    _handleMouseMove(event) {
      const drag = this._drag;
      if (!drag || !this._active) return;
      if (event.buttons === 0) return this._endDrag();
      this._altHeld = !!event.altKey;
      const { x, y } = DV.ownPoint(event, this.win.document);
      const dx = x - drag.x;
      const dy = y - drag.y;
      drag.x = x;
      drag.y = y;
      if (drag.mode === "pan") {
        this._setCamera(model().panBy(this._camera, dx, dy));
      } else if (drag.mode === "zoom") {
        this._zoomAbout(Math.exp(-dy * DRAG_ZOOM_RATE), drag.start);
      } else if (drag.mode === "window") {
        const units = Math.max(0.5, drag.window.width / 400);
        const center = drag.window.center - (y - drag.startY) * units;
        const width = Math.max(1, drag.window.width + (x - drag.startX) * units);
        // Through the pane, as a 1x1 drag: its W/L override, preset mark and readout follow (it calls setWindow).
        const c = this.controller;
        if (c && typeof c.updateWindowLevel === "function") c.updateWindowLevel(center, width);
        else this.setWindow(center, width);
      }
    }

    _endDrag() {
      if (!this._drag) return;
      this._drag = null;
      this.win.removeEventListener("mousemove", this._onMouseMove);
      this.win.removeEventListener("mouseup", this._onMouseUp);
    }

    // ---- test hooks (browser tests) ----

    _canvasCssSizeForTest() {
      return this._cssSize();
    }

    _canvasCentreForTest() {
      const size = this._cssSize();
      return [size.width / 2, size.height / 2];
    }

    /** The colour [r, g, b] at CSS point `point` of the canvas (default: its centre), drawn now. */
    _readPixelForTest(point = null) {
      this._draw();
      const ctx = this.canvas.getContext("2d");
      if (!ctx) return null;
      const dpr = this._dpr();
      const x = point ? Math.floor(point[0] * dpr) : Math.floor(this.canvas.width / 2);
      const y = point ? Math.floor(point[1] * dpr) : Math.floor(this.canvas.height / 2);
      const d = ctx.getImageData(x, y, 1, 1).data;
      return [d[0], d[1], d[2]];
    }

    /** Resolves (after a draw) when no tile is queued or in flight. */
    _idleForTest() {
      return new Promise((resolve) => {
        this._idleWaiters = this._idleWaiters || [];
        this._idleWaiters.push(resolve);
        this._checkIdle();
      });
    }

    get _lastDrawWindowForTest() {
      return this._lastDrawWindow;
    }

    get _firstTileWindowForTest() {
      return this._firstWindow;
    }

    get _uploadsForTest() {
      return this._uploading;
    }

    get _cancelledForTest() {
      return this._cancelled;
    }

    /** The base-pixel rects of the failed tiles outlined by the last draw. */
    get _failedRectsForTest() {
      return this._failedRects.map((r) => ({ ...r }));
    }

    /** The decoded default window of a cached tile of `level` (not the first tile that arrived), or null. */
    _tileWindowForTest(level) {
      for (const key of this._ownKeys) {
        if (key === this._firstKey) continue;
        const entry = this.cache.has(key) ? this.cache.get(key) : null;
        if (entry && entry.level === level && entry.window) return entry.window;
      }
      return null;
    }
  }

  SlideViewport.MAX_IN_FLIGHT_TILES = MAX_IN_FLIGHT_TILES;
  SlideViewport.MAX_VIEW_TILES = MAX_VIEW_TILES;
  SlideViewport.ERROR_COLOUR = ERROR_COLOUR;

  return Object.freeze({ MAX_IN_FLIGHT_TILES, ERROR_COLOUR, SlideViewport, sharedCache, pinFor });
});
