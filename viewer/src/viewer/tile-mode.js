/**
 * DVTileMode - tile mode (docs/viewer.md "Tile mode"): one viewport shows rows x cols consecutive images of its series,
 * or frames of its multi-frame image, drawn through the pane's GpuTileLayer (tile-layer.js) into `.viewer-tile-canvas`.
 * The grid maths is tile-grid.js's (DVTileGrid); the pane's ViewportController owns the selection and the toolbar.
 *
 *   new TileMode({ controller, area, canvas, layer, cache })
 *       controller   the pane's ViewportController: selectedSeries, getSelectedImageInstance(), selectedSeriesImageIndex /
 *                    selectedFrameIndex (the FIRST tile's image), viewerImageState (zoom, pan, rotation, flips, invert:
 *                    one view for every cell), source, win, and the hooks _showTilePosition(position) (select it as the
 *                    first tile and redraw), _tileMissing(what, instance, frameIndex) -> { text, failed } or null (why the
 *                    frame isn't here), _tileSource(instance) -> { render, windowed }, _onTileModeDrawn({ firstWindow,
 *                    isEmpty: no cell has an image, or will soon })
 *       area         the pane's .viewport-area (size; its .tile-labels layer holds the cells' number labels)
 *       canvas       the pane's .viewer-tile-canvas: shown by removing Bootstrap's .hidden, never CSS-filtered (the tile
 *                    layer windows and inverts in its shader)
 *       layer        the pane's GpuTileLayer on that canvas, shared with its slide viewport (the pane owns it, disposes it
 *                    and calls _onLayerContextLost / _onLayerContextRestored), or null: tile mode makes one on first use
 *                    and destroy() disposes it
 *       cache        the document's TileCache (DVSlideViewport.sharedCache): entries { gpuKey, layer, owner, bytes,
 *                    width, height, window }, keyed `tiles<id>/<sop>:<frame>` (a windowed render: `...@<c>,<w>` or
 *                    `...@default`), the cells on screen pinned
 *   active, grid ("1x1" when off), first (the first tile's index into positions), positions (DVTileGrid.positionList)
 *   setGrid(name)            "1x1" closes; another grid shows the tile canvas and draws. -> false for an unknown name
 *   setFirst(index)          the first tile moves there, clamped (the last page is full). -> whether it moved
 *   stepRows(n)              by n rows (±1 the wheel and a drag step, ±rows Page Up / Down). -> whether it moved
 *   cellPosition(i)          the { imageIndex, frameIndex } cell i shows, or null
 *   cellRects()              the cells' rects [{ x, y, w, h }] in the area's CSS px, for its size now (as _draw lays them out)
 *   cellAt([x, y])           the cell at area point (x, y) that shows an image, or -1 (a gap, outside, an empty cell)
 *   cellAtClient(cx, cy)     the same for a client (viewport) point
 *   cellThumbnail(i, maxDim) a data: URL of cell i as drawn (its image, the grid's view and window), at most maxDim px a
 *                            side, or null (key images' picture of a marked tile)
 *   window                   { center, width } to draw every gray cell with, or null for each image's own default
 *   render()                 one draw on the next animation frame
 *   close()                  cancels every request, drops this mode's textures from the cache (released), unpins, hides
 *                            the canvas and the labels; grid back to "1x1"
 *   destroy()                close() and dispose of a layer it made
 *
 * Requests: the cells on screen only. A cell's texture is studies.imageTexture, or, for an image the 1x1 view keeps on the
 * source's render (controller._tileSource: an overlay plane, a colour image sent as it is, no GPU texture tier),
 * studies.render decoded to an ImageBitmap - a gray one at the grid's window, asked again when that window changes (once
 * it has been still for RENDER_SETTLE_MS; the cell shows its last render meanwhile, released when the new one lands).
 * Arrivals go through layer.uploadAsync (it gunzips), each upload under its own GPU key, so one that is no longer wanted
 * (scrolled away, the grid changed or closed) is released by that key. A request for a cell scrolled away is cancelled.
 * One that somebody else cancelled while its cell is on screen is made once more; cancelled again, the cell has failed.
 * A cell that can't be shown is filled dark red, its label marked, and the status bar says which image: never a silent
 * blank. It is tried again when it comes back on screen or the grid changes. While the graphics context is lost the canvas
 * keeps its images as long as it is the same page; the label of a cell without one says why.
 *
 * Drawing: the canvas cleared to the gap colour, each cell black, then its texture fitted in the cell (contain) with the
 * pane's zoom, pan, rotation and flips, clipped to the cell. Window and invert are the draw's (one for the grid; invert
 * applies to colour and rendered cells too).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVTileMode = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const GAP_PX = 2;
  const GAP_COLOUR = [40, 40, 40];
  const CELL_COLOUR = [0, 0, 0];
  const ERROR_COLOUR = [128, 0, 0];
  // A rendered cell's re-render for a new window waits until the window has not changed for this long.
  const RENDER_SETTLE_MS = 150;

  const G = () => globalThis.DVTileGrid;
  const isCancelled = (error) => !!(error && (error.code === "CANCELLED" || error.name === "AbortError"));
  const imagesOf = (series) => ((series && series.instances) || []).filter((inst) => inst && inst.kind === "image");

  let modeSeq = 0;
  let uploadSeq = 0;

  class TileMode {
    constructor({ controller, area, canvas, layer = null, cache }) {
      this.controller = controller;
      this.area = area;
      this.canvas = canvas;
      this.cache = cache;
      this.win = (canvas && canvas.ownerDocument && canvas.ownerDocument.defaultView) || globalThis;
      this.window = null;
      this._layer = layer;
      this._ownsLayer = false;
      this._id = ++modeSeq;
      this._ownKeys = new Set(); // this mode's cache keys (sharedCache's onEvict removes evicted ones)
      this._grid = "1x1";
      this._generation = 0;
      this._inflight = new Map(); // `${sop}:${frame}` -> { requestId }
      this._errors = new Map(); // `${sop}:${frame}` -> message (cleared when the cell leaves the screen: tried again)
      this._askedAgain = new Set(); // the keys of requests made once more after somebody else cancelled them
      this._shownCells = ""; // the page that the canvas shows: its grid and cells
      this._shownImages = new Set(); // those of its cells that have their image there
      this._statusCell = null; // the `${sop}:${frame}` whose failure the status bar names (this tile mode's status)
      this._rendered = new Map(); // `${sop}:${frame}` -> cache key of the cell's last server render (shown while re-rendering)
      this._lastWindowKey = null;
      this._windowChangedAt = 0;
      this._settleTimer = 0;
      this._uploading = 0;
      this._raf = 0;
      this._rects = [];
    }

    get active() { return this._grid !== "1x1"; }
    get grid() { return this._grid; }
    // DVTileGrid.positionList: { length, at(i), indexOf(imageIndex, frameIndex) }, nothing built per frame.
    get positions() {
      const c = this.controller;
      return G().positionList(c.selectedSeries, c.getSelectedImageInstance());
    }
    get first() {
      return this._firstOf(this.positions);
    }

    // The controller's selection is the first tile: its index into `positions`, clamped so the last page is full.
    _firstOf(positions) {
      const c = this.controller;
      const frames = G().isFrames(c.selectedSeries, c.getSelectedImageInstance());
      const at = frames ? Number(c.selectedFrameIndex) || 0 : Number(c.selectedSeriesImageIndex) || 0;
      return G().clampFirst(at, positions.length, G().GRIDS[this._grid]);
    }

    setGrid(name) {
      if (!G().GRIDS[name]) return false;
      if (name === "1x1") {
        this.close();
        return true;
      }
      this._ensureLayer();
      this._grid = name;
      this._errors.clear(); // a new grid tries failed cells again
      this.canvas.classList.remove("hidden");
      const labels = this._labelsEl();
      if (labels) labels.classList.remove("hidden");
      this.render();
      return true;
    }

    setFirst(index) {
      if (!this.active) return false;
      const positions = this.positions;
      if (!positions.length) return false;
      const target = G().clampFirst(index, positions.length, G().GRIDS[this._grid]);
      if (target === this._firstOf(positions)) return false;
      this.controller._showTilePosition(positions.at(target));
      return true;
    }

    stepRows(n) {
      if (!this.active) return false;
      const positions = this.positions;
      return this.setFirst(G().stepRows(this._firstOf(positions), positions.length, G().GRIDS[this._grid], n));
    }

    cellPosition(cellIndex) {
      if (!this.active) return null;
      const [rows, cols] = G().GRIDS[this._grid];
      if (!(cellIndex >= 0 && cellIndex < rows * cols)) return null;
      const positions = this.positions;
      return positions.at(this._firstOf(positions) + cellIndex);
    }

    cellRects() {
      if (!this.active) return [];
      return G().cellRects(Math.max(0, this.area.clientWidth || 0), Math.max(0, this.area.clientHeight || 0), G().GRIDS[this._grid], GAP_PX);
    }

    cellAt(point) {
      if (!this.active || !point) return -1;
      const index = G().cellAt(this.cellRects(), point[0], point[1]);
      return index >= 0 && this.cellPosition(index) ? index : -1;
    }

    cellAtClient(clientX, clientY) {
      if (!this.active || !this.area) return -1;
      const box = DV.ownRect(this.area);
      const at = DV.ownPoint({ clientX, clientY }, this.area.ownerDocument);
      return this.cellAt([at.x - box.left, at.y - box.top]);
    }

    cellThumbnail(cellIndex, maxDim = 112) {
      const rect = this.cellRects()[cellIndex];
      if (!rect || !this.cellPosition(cellIndex) || !this._layer) return null;
      try {
        // Drawn now and copied in the same task: a WebGL canvas's buffer is only readable until it is presented.
        this._draw();
        const dpr = this._dpr();
        const scale = Math.min(1, maxDim / Math.max(rect.w, rect.h));
        const out = this.canvas.ownerDocument.createElement("canvas");
        out.width = Math.max(1, Math.round(rect.w * scale));
        out.height = Math.max(1, Math.round(rect.h * scale));
        out.getContext("2d").drawImage(this.canvas, rect.x * dpr, rect.y * dpr, rect.w * dpr, rect.h * dpr, 0, 0, out.width, out.height);
        return out.toDataURL("image/png");
      } catch (error) {
        console.warn("[tile-mode] no picture of the tile", error);
        return null;
      }
    }

    close() {
      this._generation++;
      const ids = [...this._inflight.values()].map((r) => r.requestId).filter(Boolean);
      this._inflight.clear();
      if (ids.length && this.controller.source) this.controller.source.cancel(ids);
      if (this._raf) this.win.cancelAnimationFrame(this._raf);
      this._raf = 0;
      if (this.cache) {
        pinFor(this.cache, this, []);
        for (const key of [...this._ownKeys]) this.cache.delete(key);
      }
      this._ownKeys.clear();
      this._errors.clear();
      this._askedAgain.clear();
      this._shownCells = "";
      this._shownImages.clear();
      this._rendered.clear();
      if (this._settleTimer) this.win.clearTimeout(this._settleTimer);
      this._settleTimer = 0;
      this._grid = "1x1";
      this._rects = [];
      if (this.canvas) this.canvas.classList.add("hidden");
      const labels = this._labelsEl();
      if (labels) {
        labels.replaceChildren();
        labels.classList.add("hidden");
      }
    }

    destroy() {
      this.close();
      if (this._layer && this._ownsLayer) this._layer.dispose();
      this._layer = null;
    }

    _ensureLayer() {
      if (this._layer && !this._layer.disposed) return this._layer;
      const layer = new globalThis.DVTileLayer.GpuTileLayer(this.canvas);
      this._ownsLayer = true;
      layer.onContextLost = () => this._onLayerContextLost();
      layer.onContextRestored = () => this._onLayerContextRestored();
      this._layer = layer;
      return layer;
    }

    // Every texture went with the context: forget them, and request what is on screen again once it is back.
    _onLayerContextLost() {
      for (const key of [...this._ownKeys]) this.cache.delete(key);
      this._ownKeys.clear();
      this._rendered.clear();
      this.render(); // a cell that was still to be drawn says why it is black
    }

    _onLayerContextRestored() {
      this.render();
    }

    _labelsEl() {
      return this.area ? this.area.querySelector(".tile-labels") : null;
    }

    _cacheKey(key) {
      return `tiles${this._id}/${key}`;
    }

    // A frame of one image, and of one version of its content where it has one (study-store.js contentMark): what was
    // fetched for another version is never drawn for it.
    _cellKey(instance, frameIndex) {
      const sop = instance.sopInstanceUID;
      return `${sop}:${frameIndex}${typeof DV.contentMark === "function" ? DV.contentMark("", "", sop) : ""}`;
    }

    /** Whether that frame is on the screen, and not on its way. */
    showsImage(sopInstanceUID, frameIndex) {
      return this._shownImages.has(this._cellKey({ sopInstanceUID }, frameIndex));
    }

    // Why that frame isn't here (controller._tileMissing: a study that is still arriving) -> { text, failed } or null.
    _missing(what, instance, frameIndex) {
      const c = this.controller;
      return typeof c._tileMissing === "function" ? c._tileMissing(what, instance, frameIndex) : null;
    }

    // Objects have other content, or were withdrawn or removed: their cells are empty when this returns, the others stay.
    contentReplaced(sops) {
      if (!this.active) return;
      const of = (key) => sops.has(key.slice(0, key.indexOf(":")));
      const prefix = this._cacheKey("");
      for (const key of [...this._ownKeys]) if (of(key.slice(prefix.length))) this.cache.delete(key);
      for (const map of [this._rendered, this._errors]) for (const key of [...map.keys()]) if (of(key)) map.delete(key);
      this._draw();
    }

    // Images came or failed (sops; null: any may have): a cell that failed is tried again.
    arrivalChanged(sops) {
      if (!this.active) return;
      for (const key of [...this._errors.keys()]) if (!sops || sops.has(key.slice(0, key.indexOf(":")))) this._errors.delete(key);
      this.render();
    }

    // The cache entry under `cacheKey` if it is held and was uploaded to this mode's layer, else null.
    _held(cacheKey) {
      if (!cacheKey || !this.cache.has(cacheKey)) return null;
      const entry = this.cache.get(cacheKey);
      return entry && entry.layer === this._layer ? entry : null;
    }

    // { render, windowed }: controller._tileSource(instance), a texture ({ render: false }) when it has no say.
    _sourceOf(instance) {
      const c = this.controller;
      const how = typeof c._tileSource === "function" ? c._tileSource(instance) : null;
      return how && how.render ? { render: true, windowed: !!how.windowed } : { render: false, windowed: false };
    }

    // The window a rendered gray cell is asked for: "c,w", or "default" (the image's own).
    _windowKey() {
      const w = this.window;
      return w ? `${w.center},${w.width}` : "default";
    }

    _settleLater() {
      if (this._settleTimer) return;
      const wait = Math.max(0, RENDER_SETTLE_MS - (Date.now() - this._windowChangedAt)) + 5;
      this._settleTimer = this.win.setTimeout(() => {
        this._settleTimer = 0;
        this.render();
      }, wait);
    }

    _dpr() {
      return Number(this.win.devicePixelRatio) > 0 ? Number(this.win.devicePixelRatio) : 1;
    }

    /** The images on the screen: [{image, frame}] (an index among the series' images, and a frame of it), in cell order. */
    shownPositions() {
      const { positions } = this;
      const [rows, cols] = G().GRIDS[this._grid];
      const first = this._firstOf(positions);
      const shown = Array.from({ length: rows * cols }, (_, i) => positions.at(first + i)).filter(Boolean);
      return shown.map(({ imageIndex, frameIndex }) => ({ image: imageIndex, frame: frameIndex }));
    }

    // ---- drawing ----

    render() {
      if (!this.active) return;
      this._forgetErrorsOffScreen();
      this.isDrawn = false; // every tile of the page is on the screen
      if (this._raf) return;
      this._raf = this.win.requestAnimationFrame(() => {
        this._raf = 0;
        this._draw();
      });
    }

    // render(), drawn in this frame and not in the next one.
    drawNow() {
      this.render();
      if (!this._raf) return;
      this.win.cancelAnimationFrame(this._raf);
      this._raf = 0;
      this._draw();
    }

    // A failed cell is tried again once it has left the screen and comes back (or the grid changes). Done on every
    // render request, not only in the frame's draw: a page away and back within one frame still leaves the screen.
    _forgetErrorsOffScreen() {
      if (!this._errors.size) return;
      const c = this.controller;
      const positions = this.positions;
      const first = this._firstOf(positions);
      const [rows, cols] = G().GRIDS[this._grid];
      const images = imagesOf(c.selectedSeries);
      const visible = new Set();
      for (let i = 0; i < rows * cols; i += 1) {
        const position = positions.at(first + i);
        const instance = position && images[position.imageIndex];
        if (instance) visible.add(this._cellKey(instance, position.frameIndex));
      }
      for (const key of [...this._errors.keys()]) if (!visible.has(key)) this._errors.delete(key);
    }

    _draw() {
      if (!this.active || !this._layer) return;
      const c = this.controller;
      const T = globalThis.DVTileLayer;
      const grid = G().GRIDS[this._grid];
      const width = Math.max(0, this.area.clientWidth || 0);
      const height = Math.max(0, this.area.clientHeight || 0);
      if (!width || !height) return; // a pane hidden behind a maximized one: drawn again when it shows
      const dpr = this._dpr();
      const cw = Math.max(1, Math.round(width * dpr));
      const ch = Math.max(1, Math.round(height * dpr));
      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
        this._shownCells = ""; // another size: the canvas is empty
      }

      const positions = this.positions;
      const first = this._firstOf(positions);
      const images = imagesOf(c.selectedSeries);
      const frames = G().isFrames(c.selectedSeries, c.getSelectedImageInstance());
      const rects = G().cellRects(width, height, grid, GAP_PX);
      this._rects = rects;
      const state = c.viewerImageState || {};
      const quads = [];
      const drawn = [];
      const wanted = new Map();
      const labels = [];
      const withImage = new Set();
      let firstWindow = null;
      const visible = new Set();
      const windowKey = this._windowKey();
      if (windowKey !== this._lastWindowKey) {
        this._lastWindowKey = windowKey;
        this._windowChangedAt = Date.now();
      }
      rects.forEach((rect, i) => {
        const position = positions.at(first + i);
        if (!position) return;
        const instance = images[position.imageIndex];
        if (!instance) return;
        const key = this._cellKey(instance, position.frameIndex);
        const cellPx = [rect.x * dpr, rect.y * dpr, rect.w * dpr, rect.h * dpr];
        const fill = (colour) => ({ fill: colour, matrix: [cellPx[2], 0, 0, cellPx[3], cellPx[0], cellPx[1]], uv: [1, 1] });
        const number = frames ? position.frameIndex + 1 : position.imageIndex + 1;
        visible.add(key);
        const error = this._errors.get(key);
        const what = frames ? t("Frame {number}", { number }) : t("Image {number}", { number });
        const missing = this._missing(what, instance, position.frameIndex);
        quads.push(fill(error || (missing && missing.failed) ? ERROR_COLOUR : CELL_COLOUR));
        labels.push({ key, rect, text: String(number), error: error || null, missing, what });
        if (error || missing) return;
        // How this cell is fetched (controller._tileSource): a texture, or the source's render (an image the 1x1 view
        // keeps on studies.render: overlay planes, a colour image sent as it is, no GPU texture tier) - a gray one
        // rendered at the grid's window, so its request key carries that window.
        const how = this._sourceOf(instance);
        const requestKey = how.render && how.windowed ? `${key}@${windowKey}` : key;
        const own = this._held(this._cacheKey(requestKey));
        let entry = own;
        if (!own) {
          const item = { key: requestKey, cell: key, instance, frameIndex: position.frameIndex, what, name: `${frames ? "Frame" : "Image"} ${number}`, how }; // name: for the console
          // A re-render for a new window: the cell keeps its last render meanwhile, and asks only once the window has
          // stopped changing (a W/L drag asks once at its end, not on every move).
          const previous = how.render ? this._held(this._rendered.get(key)) : null;
          entry = previous;
          if (previous && Date.now() - this._windowChangedAt < RENDER_SETTLE_MS) this._settleLater();
          else wanted.set(requestKey, item);
        }
        if (!entry) return;
        if (i === 0) firstWindow = entry.window;
        const cacheKey = own ? this._cacheKey(requestKey) : this._rendered.get(key);
        drawn.push(cacheKey);
        withImage.add(key);
        quads.push({ key: entry.gpuKey, matrix: this._cellMatrix(rect, entry, state, dpr), uv: [1, 1], clip: cellPx });
      });
      // A failed cell is tried again once it has left the screen and comes back (or the grid changes).
      for (const key of [...this._errors.keys()]) if (!visible.has(key)) this._errors.delete(key);
      // An off-screen cell's last render is kept only while the cache still holds it (it is shown again, meanwhile, if
      // the cell comes back at a new window): the map never outgrows the cache.
      for (const [key, cacheKey] of [...this._rendered]) if (!visible.has(key) && !this.cache.has(cacheKey)) this._rendered.delete(key);
      this.isDrawn = !wanted.size && !this._errors.size;
      this.isFull = drawn.length === labels.length;
      this.hasFailed = labels.some(({ error, missing }) => !!error || (!!missing && missing.failed));
      this._updateRequests(wanted);
      pinFor(this.cache, this, drawn);
      const w = this.window;
      const isPresented = this._layer.draw({
        quads,
        windowCenter: w ? w.center : null,
        windowWidth: w ? w.width : null,
        invert: !!state.invert,
        background: GAP_COLOUR,
      });
      const cells = [this._grid, ...visible].join("|");
      if (isPresented) {
        this._shownCells = cells;
        this._shownImages = withImage;
      } else {
        // The context is lost. The images of another page, or one that isn't there any more, are never under these labels, and no
        // cell is black without a word.
        const isOld = cells !== this._shownCells || labels.some(({ key, error, missing }) => (error || missing) && this._shownImages.has(key));
        if (isOld) {
          this._shownCells = "";
          this._shownImages.clear();
          this.canvas.width = cw; // black
        }
        for (const label of labels) {
          if (label.error || label.missing || this._shownImages.has(label.key)) continue;
          label.missing = { text: t("{what} can't be drawn at the moment: the graphics processor was reset", { what: label.what }), failed: false };
        }
      }
      this._syncLabels(labels);
      if (typeof c._onTileModeDrawn === "function") {
        // Cells whose images are on their way to the screen aren't empty: a page turned would take the badge away and back.
        const isEmpty = labels.length > 0 && labels.every(({ error, missing }) => !!(error || missing));
        c._onTileModeDrawn({ firstWindow, isEmpty });
      }
    }

    // The image fitted in its cell (contain), then the pane's view: zoom, rotation and flips about the image centre, pan in
    // CSS px - the transform applyViewerImageState gives the 1x1 view.
    _cellMatrix(rect, entry, state, dpr) {
      const fit = Math.min(rect.w / entry.width, rect.h / entry.height);
      const zoom = Number(state.zoom) > 0 ? Number(state.zoom) : 1;
      const m = globalThis.DVTileLayer.quadMatrix({ x: 0, y: 0, w: entry.width, h: entry.height }, {
        centerX: entry.width / 2, centerY: entry.height / 2, scale: fit * zoom * dpr, rotation: Number(state.rotation) || 0,
        flipH: !!state.flipH, flipV: !!state.flipV, canvasWidth: 0, canvasHeight: 0,
      });
      m[4] += (rect.x + rect.w / 2 + (Number(state.panX) || 0)) * dpr;
      m[5] += (rect.y + rect.h / 2 + (Number(state.panY) || 0)) * dpr;
      return m;
    }

    _syncLabels(labels) {
      const layer = this._labelsEl();
      if (!layer) return;
      const doc = layer.ownerDocument;
      while (layer.children.length > labels.length) layer.lastChild.remove();
      labels.forEach((label, i) => {
        let el = layer.children[i];
        if (!el) {
          el = doc.createElement("div");
          el.className = "tile-label";
          layer.appendChild(el);
        }
        el.textContent = label.missing ? label.missing.text : label.text;
        el.classList.toggle("tile-label-missing", !!label.missing);
        el.style.maxWidth = label.missing ? `${label.rect.w}px` : "";
        // The cell's top-right corner: the pane's own HUD sits in the top-left one.
        el.style.left = `${label.rect.x + label.rect.w}px`;
        el.style.top = `${label.rect.y}px`;
        el.classList.toggle("tile-label-error", !!(label.error || (label.missing && label.missing.failed)));
        el.title = label.missing ? label.missing.text : label.error ? t("{what} could not be shown: {reason}", { what: label.what, reason: label.error }) : label.what;
      });
    }

    // ---- requests ----

    _updateRequests(wanted) {
      const cancel = [];
      for (const [key, request] of this._inflight) {
        if (wanted.has(key)) continue;
        this._inflight.delete(key);
        this._askedAgain.delete(key);
        if (request.requestId) cancel.push(request.requestId);
      }
      if (cancel.length) this.controller.source.cancel(cancel);
      for (const item of wanted.values()) if (!this._inflight.has(item.key)) this._request(item);
    }

    _request(item) {
      const c = this.controller;
      const inst = item.instance;
      const generation = this._generation;
      const bitmap = item.how.render;
      const base = {
        studyInstanceUID: inst.studyInstanceUID, seriesInstanceUID: inst.seriesInstanceUID, sopInstanceUID: inst.sopInstanceUID, frameIndex: item.frameIndex,
      };
      let promise;
      if (bitmap) {
        // As the 1x1 view asks for it, at the pane's size and the grid's window.
        const size = typeof c.getViewportSize === "function" ? c.getViewportSize() : { width: 512, height: 512 };
        const payload = { ...base, viewportWidth: size.width, viewportHeight: size.height, format: "jpeg", priority: "interactive", ...(DV.vcWithoutPlanes ? DV.vcWithoutPlanes(c.source) : {}) };
        const w = this.window;
        if (item.how.windowed && w) {
          payload.windowCenter = w.center;
          payload.windowWidth = w.width;
        }
        promise = c.source.wsRequest("studies.render", payload);
      } else {
        promise = c.source.wsRequest("studies.imageTexture", base);
      }
      const request = { requestId: (promise && promise.requestId) || null };
      this._inflight.set(item.key, request);
      const current = () => generation === this._generation && this._inflight.get(item.key) === request;
      const settle = () => {
        if (this._inflight.get(item.key) === request) this._inflight.delete(item.key);
      };
      Promise.resolve(promise).then(
        async (response) => {
          if (!current()) return settle(); // dropped before it arrived: nothing was uploaded
          const layer = this._layer;
          const gpuKey = `${this._cacheKey(item.key)}#${++uploadSeq}`;
          let bytes;
          let image = null;
          let imageSize = null; // read before the bitmap is closed
          this._uploading++;
          try {
            let source = response;
            if (bitmap) {
              if (!response || !(response.dataBytes instanceof Uint8Array) || !response.dataBytes.length) throw new Error("the render had no image data");
              image = await this.win.createImageBitmap(new this.win.Blob([response.dataBytes], { type: response.mimeType || "image/jpeg" }));
              source = { bitmap: image };
              imageSize = { width: image.width, height: image.height };
            }
            if (!current()) return settle();
            bytes = await layer.uploadAsync(gpuKey, source);
          } catch (error) {
            if (layer) layer.release(gpuKey);
            if (!current() || (error && error.rendererDisposed)) return settle();
            settle();
            return this._fail(item, error);
          } finally {
            this._uploading--;
            if (image && typeof image.close === "function") image.close();
          }
          // release(key) does not stop an upload in flight: one no longer wanted is released here, by its own key.
          if (!current()) {
            layer.release(gpuKey);
            return settle();
          }
          const cacheKey = this._cacheKey(item.key);
          if (this.cache.has(cacheKey)) {
            layer.release(gpuKey);
          } else {
            const meta = (response && response.texture) || {};
            // A render's bitmap can have another shape than the image (a 64 px floor per side): the cell's geometry is the
            // image's own Columns x Rows, as the measurements fit it; the bitmap is only its texture.
            const nativeW = Number(item.instance && item.instance.columns);
            const nativeH = Number(item.instance && item.instance.rows);
            const native = nativeW > 0 && nativeH > 0;
            const width = bitmap ? (native ? nativeW : imageSize.width) : Number(meta.width);
            const height = bitmap ? (native ? nativeH : imageSize.height) : Number(meta.height);
            // A texture's own default window; a render says the window it was drawn at.
            const center = bitmap ? response.windowCenter : meta.defaultWindowCenter;
            const span = bitmap ? response.windowWidth : meta.defaultWindowWidth;
            const window = center != null && span != null && Number.isFinite(Number(center)) && Number(span) > 0 ? { center: Number(center), width: Number(span) } : null;
            this._ownKeys.add(cacheKey);
            this.cache.set(cacheKey, { gpuKey, layer, owner: this, bytes, width: width || 1, height: height || 1, window }, bytes);
          }
          if (bitmap) {
            // The cell's newest render replaces the one it showed meanwhile: that texture is released now.
            const previous = this._rendered.get(item.cell);
            this._rendered.set(item.cell, cacheKey);
            if (previous && previous !== cacheKey) this.cache.delete(previous);
          }
          // The cell the status bar names as failed is shown now: that status goes, if it is still the one written.
          if (this._statusCell != null && this._statusCell === item.cell) {
            this._statusCell = null;
            if (typeof DV.clearStatusTextOf === "function") DV.clearStatusTextOf(this);
          }
          this._askedAgain.delete(item.key);
          settle();
          this.render();
        },
        (error) => {
          const wanted = current();
          settle();
          if (!wanted) return;
          // Cancelled, and not by this tile mode: its cell is still on the screen and would stay black.
          if (isCancelled(error) && !this._askedAgain.has(item.key)) {
            this._askedAgain.add(item.key);
            this.render();
            return;
          }
          this._askedAgain.delete(item.key);
          this._fail(item, error);
        }
      );
    }

    // A cell that can't be shown is marked (dark red, its label flagged) and the status bar says which image.
    _fail(item, error) {
      if (!this.active) return;
      // A study that changes while it is open says itself what is wrong with the image; the cell shows that.
      if (this._missing(item.what, item.instance, item.frameIndex)) {
        console.warn(`[tile-mode] ${item.name} could not be shown`, error);
        this.render();
        return;
      }
      const message = (error && error.message) || String(error || "failed");
      this._errors.set(item.cell, message);
      console.warn(`[tile-mode] ${item.name} could not be shown`, error);
      this._statusCell = item.cell; // the cell whose failure the status bar names (owned by this tile mode)
      if (typeof DV.setStatusText === "function") DV.setStatusText(t("{what} could not be shown: {reason}", { what: item.what, reason: message }), this);
      this.render();
    }

    // ---- test hooks (browser tests) ----

    /** The cells' rects in the viewport area's CSS px (as last drawn). */
    _cellRectsForTest() {
      if (!this._rects.length && this.active) {
        this._rects = G().cellRects(this.area.clientWidth || 0, this.area.clientHeight || 0, G().GRIDS[this._grid], GAP_PX);
      }
      return this._rects.map((r) => ({ ...r }));
    }

    /** The colour [r, g, b] at CSS point `point` of the canvas, drawn now. */
    _readPixelForTest(point) {
      this._draw();
      const ctx = this.canvas.getContext("2d");
      if (!ctx) return null;
      const dpr = this._dpr();
      const d = ctx.getImageData(Math.floor(point[0] * dpr), Math.floor(point[1] * dpr), 1, 1).data;
      return [d[0], d[1], d[2]];
    }

    /** Resolves (after a draw) when no cell is in flight or uploading. */
    _idleForTest() {
      return new Promise((resolve) => {
        const check = () => {
          if (this._inflight.size || this._uploading || this._raf) {
            this.win.setTimeout(check, 20);
            return;
          }
          this._draw();
          if (this._inflight.size) this.win.setTimeout(check, 20);
          else resolve();
        };
        check();
      });
    }

    /** Textures this mode holds in its layer. */
    _textureCountForTest() {
      return this._layer && this._layer._textures ? this._layer._textures.size : 0;
    }

    _pinnedForTest() {
      const pins = this.cache && this.cache._pinsByOwner && this.cache._pinsByOwner.get(this);
      return pins ? pins.length : 0;
    }
  }

  // The document's cache pins the union of its owners' sets (slide-viewport.js pinFor).
  function pinFor(cache, owner, keys) {
    globalThis.DVSlideViewport.pinFor(cache, owner, keys);
  }

  TileMode.GAP_PX = GAP_PX;
  TileMode.ERROR_COLOUR = ERROR_COLOUR;

  return Object.freeze({ TileMode, GAP_PX, ERROR_COLOUR });
});
