/**
 * Drawing segments on a pane: brush, eraser, outlines that are filled or cut out, regions that are grown, and the panel of the toolbar's Segment button. One
 * SegmentTool per pane, beside its measurement overlay, whose mapping (context().projection) it uses; what is drawn goes through the session's
 * editor (segmentation-edit.js): in points of the image, and on an MPR plane in patient positions.
 *
 *   modes of ViewportController.viewerToolMode: "segment-brush", "segment-eraser", "segment-freehand", "segment-polygon", "segment-grow",
 *     "segment-shape" (on a slide, segmentation-shapes-tool.js)
 *   tool.isAvailable()            whether segments can be drawn on what the pane shows
 *   tool.onMouseDown(event)       true when it took the press; the moves and the release are its own (pointer moves of the window)
 *   tool.onWheel(event)           Alt + wheel: the brush's size
 *   tool.cancel(), dropUnfinished(), finishPolygon()   as the overlay's: true when there was something
 *   DV.segmentTools               {NAMES, choose(controller, name), paint(controller), follow(editor, grid), wire(dispatch), key(controller, key)}
 *
 * On a slide the points are the base level's, whatever is painted at: a brush is as large on the screen at every zoom, so it is finer when zoomed in.
 * Alt + wheel is the slide's own there.
 *
 * Shift turns a tool around while it is held at the press: the brush erases, the eraser paints, an outline is cut out.
 */
(function (DV) {
  "use strict";
  const { t } = DVI18n; // eslint-disable-line no-undef

  const NAMES = Object.freeze(["brush", "eraser", "freehand", "polygon", "grow", "shape"]);
  const MIN_SIZE = 0.002;
  const MAX_SIZE = 0.5;
  const CLOSE_PX = 8; // a click this near the first point closes a polygon
  const MAX_SLIDE_RADIUS = 1024; // of a brush, in pixels of the level that is painted at
  const STEP_PX = 2; // between the points of a freehand line
  const SVG = "http://www.w3.org/2000/svg";

  const labels = () => ({ brush: t("Brush"), eraser: t("Eraser"), freehand: t("Freehand fill"), polygon: t("Polygon fill"), grow: t("Grow region"), shape: t("Shapes") });
  const ICONS = {
    brush: '<path d="M13.5 2.5 7 9M7 9l-1.8-.6C3.4 8.6 3.6 11 1.8 12.4c2 1.3 5.6 1 6.4-1.2z"/>',
    eraser: '<path d="M6 13h8M9.5 2.5l4 4-6.5 6.5H5l-2.5-2.5zM6 6l4 4"/>',
    freehand: '<path fill="currentColor" fill-opacity=".35" d="M3 9C2 5 6 2 9.5 3s5 5 3 8-8 2.500-9.500-2z"/>',
    polygon: '<path fill="currentColor" fill-opacity=".35" d="M2.500 6 8 2l5.500 5-2.500 6.500H4.500z"/>',
    grow: '<circle cx="8" cy="8" r="2" fill="currentColor"/><path stroke-dasharray="2.2 2.2" d="M3 9C1.500 5 5 1.800 9 2.200s6 4.500 4.500 8-9 4.500-10.500-1.200z"/>',
  };
  ICONS.shape = '<circle cx="5.5" cy="5.5" r="3.5"/><path d="M8 13.5 14 13 12.5 7.5z"/><circle cx="3" cy="13" r="1" fill="currentColor"/>';
  const icon = (name) => `<svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

  const editor = () => DV.segmentationEditor || null;
  const slideOf = (controller) => (DV.segmentationSlideOf ? DV.segmentationSlideOf(controller) : null);
  const nameOf = (mode) => (typeof mode === "string" && mode.startsWith("segment-") && NAMES.includes(mode.slice(8)) ? mode.slice(8) : null);

  class SegmentTool {
    constructor(controller) {
      this.c = controller;
      this.win = controller.win;
      this.doc = controller.doc;
      this.area = controller.$root.find(".viewport-area")[0];
      this.svg = null;
      this.stroke = null; // being painted: {stroke, last, key}
      this.outline = null; // being drawn: {name, points, erase, key, cursor}
      this.shapes = DV.ShapeTool ? new DV.ShapeTool(this) : null;
      this.at = null; // where the pointer is, in the pane's px, or null
      this.ends = new AbortController();
      const options = { signal: this.ends.signal };
      this.win.addEventListener("mousemove", (e) => this._move(e), options);
      this.win.addEventListener("mouseup", (e) => this._up(e), options);
      this.area.addEventListener("dblclick", (e) => this.outline && this.outline.name === "polygon" && (e.preventDefault(), this.finishPolygon()), options);
      this.area.addEventListener("mouseleave", () => {
        this.at = null;
        this.render();
      }, options);
    }

    destroy() {
      this.dropUnfinished();
      this.ends.abort();
      if (this.svg) this.svg.remove();
      this.svg = null;
    }

    get isBusy() {
      return !!(this.stroke || this.outline || (this.shapes && this.shapes.isBusy));
    }

    get name() {
      return nameOf(this.c.viewerToolMode);
    }

    isAvailable() {
      const { c } = this;
      const e = editor();
      if (!e || !e.canDraw || !c.measureOverlay || c.destroyed) return false;
      if (slideOf(c)) return true;
      if (c.mprController && c.mprController.active) return !c._isVolumeRendering();
      return c.isImageSelectionActive();
    }

    // An MPR plane of a volume that is here: view and volume as segmentation-edit.js takes them.
    _planeContext() {
      const { c } = this;
      const ctx = c.measureOverlay.context();
      const source = ctx && ctx.mode === "mpr" ? c._resolveGpuProbeSource() : null;
      const image = source && source.kind === "volume" ? DV.imageOfVolume(c) : null;
      if (!image) return null;
      const { origin, rowDir, colDir, mmPerPxCol } = ctx.basis;
      const metadata = DV.findInstanceMetadataInStudy(c.studyEntry.metadata, null, image.sop);
      return {
        ...ctx, sopUid: image.sop, frameIndex: image.frame, metadata, mmPerPx: mmPerPxCol, volume: { renderer: source.renderer, meta: source.meta },
        view: { point: origin, row: rowDir, column: colDir }, key: [origin, rowDir, colDir].map((v) => v.map((x) => x.toFixed(4)).join()).join("/"),
      };
    }

    // From the pane to where the editor wants it, and back.
    _point(ctx, s) {
      const p = ctx.projection.toImage(s);
      return ctx.view ? ctx.fromImage(p) : p;
    }

    _toScreen(ctx, p) {
      return ctx.projection.toScreen(ctx.view ? ctx.toImage(p) : p);
    }

    // The image at a place of the pane, in the overlay's terms, or null: none, or another is on the screen than the one that is selected.
    _context(s, key = null) {
      const { c } = this;
      const overlay = c.measureOverlay;
      const tiles = overlay && overlay._tiles();
      if (!overlay || !c.studyEntry) return null;
      if (c.mprController && c.mprController.active) {
        const plane = this._planeContext();
        return plane && (!key || plane.key === key) ? plane : null;
      }
      let ctx = null;
      if (tiles) {
        if (key) ctx = overlay._cellContexts(tiles).find((x) => `${x.sopUid}/${x.frameIndex}` === key) || null;
        else {
          const cell = tiles.cellAt(s);
          ctx = cell < 0 ? null : overlay.context({ cell });
          if (ctx && !tiles.showsImage(ctx.sopUid, ctx.frameIndex)) ctx = null;
        }
      } else {
        ctx = overlay.context();
        const slide = ctx && ctx.mode === "slide" ? slideOf(c) : null;
        if (slide) return Object.assign(ctx, { slide, key: slide.key });
        if (ctx && ctx.mode !== "2d") return null;
        const inst = c.getSelectedImageInstance();
        if (ctx && c._drawnKey !== c._frameKey(inst, c.selectedFrameIndex || 0)) ctx = null;
      }
      if (!ctx) return null;
      ctx.key = `${ctx.sopUid}/${ctx.frameIndex}`;
      return key && ctx.key !== key ? null : ctx;
    }

    _on(ctx) {
      if (ctx.slide) return { entry: this.c.studyEntry, series: this.c.selectedSeries, image: DVSegmentationSlide.imageOf(ctx.slide), slide: ctx.slide }; // eslint-disable-line no-undef
      return {
        entry: this.c.studyEntry, series: this.c.selectedSeries, image: DV.segmentationImageOf(ctx.sopUid, ctx.frameIndex, ctx.metadata),
        ...(ctx.view ? { view: ctx.view, volume: ctx.volume } : {}),
      };
    }

    /** The brush's radius in columns of the image. On a slide it is a part of the pane, from half a pixel of the level that is painted at. */
    radius(ctx, image) {
      const e = editor();
      if (!ctx.slide) return e.radiusOn(image);
      const pixel = ctx.slide.base.columns / e.levelOn(ctx.slide).columns;
      const wanted = (e.tool.size * Math.min(ctx.rect.width, ctx.rect.height)) / 2 / ctx.projection.scale;
      return Math.max(pixel / 2, Math.min(MAX_SLIDE_RADIUS * pixel, wanted));
    }

    // The brush on an image, its radius in columns, or in mm on a plane.
    _brush(at, ctx) {
      const { tool } = editor();
      const radius = this.radius(ctx, at.image);
      return { radius: at.view ? radius * at.image.geometry.spacing[1] : radius, ball: tool.ball, soft: tool.soft };
    }

    /** The values of what the pane shows (segmentation-edit.js valuesAt), or null: nothing is shown that could be drawn on. */
    values() {
      const ctx = this.isAvailable() ? this._context(this.at || [0, 0]) || this._context([0, 0]) : null;
      return ctx && editor().valuesAt(this._on(ctx));
    }

    /** The window that the pane's image is shown with, in the values' unit: {from, to} or null. */
    windowOf(values) {
      const { currentWindowCenter: center, currentWindowWidth: width } = this.c;
      if (!values || values.why || center == null || !(width > 0)) return null;
      return { from: (center - width / 2) * values.factor, to: (center + width / 2) * values.factor };
    }

    // The range that the brush and the region keep to: null: any value; undefined: the images have none.
    _range() {
      const { tool } = editor();
      if (!tool.isByRange || isOff("segment-range")) return null;
      const values = this.values();
      if (!values || values.why) return undefined;
      return tool.ranges[values.unit] || Object.values(this.windowOf(values) || { from: -Infinity, to: Infinity });
    }

    // The label that an extension gave the tool, and whose it is.
    get _pen() {
      const config = DV.viewerConfig;
      return (config && config.penFor && config.penFor(this.c.viewerToolMode)) || {};
    }

    onMouseDown(event) {
      const { name } = this;
      if (!name || event.button !== 0 || !this.isAvailable()) return false;
      event.preventDefault();
      const s = this.c.measureOverlay._local(event);
      this.at = s;
      if (this.outline && this.outline.name === "polygon") {
        this._corner(s);
        return true;
      }
      if (this.c.holdPlayedFrame) this.c.holdPlayedFrame();
      const ctx = this._context(s);
      if (!ctx) { // a gap between tiles, or an image that isn't there yet: the press is the tool's all the same
        if (this.c.mprController && this.c.mprController.active) editor().setStatus(t("The volume is still loading: segments can be drawn on it once it is here"));
        return true;
      }
      if (this.c.stopMultiframePlayback) this.c.stopMultiframePlayback();
      const e = editor();
      if (name === "shape") {
        if (ctx.slide) this.shapes.down(ctx, s, event);
        this.render();
        return true;
      }
      const turned = event.shiftKey;
      const isOutline = name === "freehand" || name === "polygon";
      const erase = isOutline ? e.tool.cut !== turned : (name === "eraser") !== turned;
      const { label = null, extension = null, keep = true } = this._pen;
      const options = { erase, label, extension, isKeptElsewhere: !keep };
      const p = this._point(ctx, s);
      const on = this._on(ctx);
      if (name === "grow") {
        this._grow(on, p, { ...options, erase: turned });
        return true;
      }
      if (isOutline) {
        const why = e.whyNot(on, options);
        if (why) {
          e.setStatus(why);
          return true;
        }
        this.outline = { name, points: [p], options, key: ctx.key, cursor: p, last: s };
        this.render();
        return true;
      }
      const brush = this._brush(on, ctx);
      const stroke = e.beginStroke(on, { ...options, ...brush, range: this._range() || null });
      if (!stroke) return true;
      this.stroke = { stroke, last: p, key: ctx.key, brush };
      stroke.line(p, p, this.stroke.brush);
      this.render();
      return true;
    }

    _grow(on, p, options) {
      const e = editor();
      const values = this.values();
      if (!values) return;
      if (values.why) return void e.setStatus(values.why);
      const { from, to } = this.windowOf(values) || { from: 0, to: 0 };
      e.growAt(on, p, { ...options, range: this._range(), spread: e.tool.spread * (to - from), through: e.tool.through });
    }

    _corner(s) {
      const { outline } = this;
      const ctx = this._context(s, outline.key);
      if (!ctx) return void this.dropUnfinished();
      const first = this._toScreen(ctx, outline.points[0]);
      if (outline.points.length >= 3 && Math.hypot(first[0] - s[0], first[1] - s[1]) <= CLOSE_PX) return void this.finishPolygon();
      outline.cursor = this._point(ctx, s);
      outline.points.push(outline.cursor);
      this.render();
    }

    _move(event) {
      const { name } = this;
      if (!name && !this.stroke && !this.outline) return;
      const isOver = this.area.contains(event.target);
      const isShaped = !!this.shapes && this.shapes.isBusy;
      if (!isOver && !this.stroke && !this.outline && !isShaped) {
        if (this.at) {
          this.at = null;
          this.render();
        }
        return;
      }
      const s = this.c.measureOverlay ? this.c.measureOverlay._local(event) : null;
      if (!s) return;
      this.at = s;
      if (isShaped) {
        const ctx = this._context(s, slideOf(this.c) ? slideOf(this.c).key : null);
        if (!ctx || !ctx.slide) return void this.dropUnfinished();
        this.shapes.move(ctx, s, event);
      } else if (this.stroke) {
        if (event.buttons === 0) return void this._endStroke();
        const ctx = this._context(s, this.stroke.key);
        // Another image is there now: what was drawn on the one before stays.
        if (!ctx) return void this._endStroke();
        const p = this._point(ctx, s);
        this.stroke.stroke.line(this.stroke.last, p, this.stroke.brush);
        this.stroke.last = p;
      } else if (this.outline) {
        const ctx = this._context(s, this.outline.key);
        if (!ctx) return void this.dropUnfinished();
        const p = this._point(ctx, s);
        this.outline.cursor = p;
        if (this.outline.name === "freehand") {
          if (event.buttons === 0) return void this._endOutline();
          const { last } = this.outline;
          if (Math.hypot(s[0] - last[0], s[1] - last[1]) >= STEP_PX) {
            this.outline.points.push(p);
            this.outline.last = s;
          }
        }
      }
      this.render();
    }

    _up() {
      if (this.shapes && this.shapes.isBusy) {
        this.shapes.up();
        this.render();
      } else if (this.stroke) this._endStroke();
      else if (this.outline && this.outline.name === "freehand") this._endOutline();
    }

    _endStroke() {
      const { stroke } = this.stroke;
      this.stroke = null;
      stroke.end();
      this.render();
    }

    _endOutline() {
      const { outline } = this;
      this.outline = null;
      const ctx = outline.points.length >= 3 ? this._context(this.at, outline.key) : null;
      const stroke = ctx && editor() && editor().beginStroke(this._on(ctx), outline.options);
      if (stroke) {
        stroke.fill(outline.points);
        stroke.end();
      }
      this.render();
    }

    finishPolygon() {
      if (this.shapes && this.shapes.finish()) return true;
      if (!this.outline || this.outline.name !== "polygon") return false;
      this._endOutline();
      return true;
    }

    dropUnfinished() {
      const { stroke, outline } = this;
      if (this.shapes && this.shapes.drop()) {
        this.render();
        return true;
      }
      if (!stroke && !outline) return false;
      this.stroke = null;
      this.outline = null;
      if (stroke) stroke.stroke.abort();
      this.render();
      return true;
    }

    cancel() {
      return !!(editor() && editor().stopGrowing()) || this.dropUnfinished();
    }

    /** Backspace while a polygon is drawn: its last corner goes; or the shape that was picked does. */
    dropCorner() {
      if (this.name === "shape" && this.shapes.back()) {
        this.render();
        return true;
      }
      if (!this.outline || this.outline.name !== "polygon") return false;
      this.outline.points.pop();
      if (!this.outline.points.length) this.outline = null;
      this.render();
      return true;
    }

    onWheel(event) {
      const { name } = this;
      if (!event.altKey || (name !== "brush" && name !== "eraser") || !this.isAvailable() || slideOf(this.c)) return false;
      const delta = event.deltaY || event.deltaX;
      if (delta) resize(delta > 0 ? 1 / 1.12 : 1.12);
      this.render();
      return true;
    }

    // ---- what is drawn of the tool itself ----

    // The values of the image under the pointer are asked for before the press that needs them.
    _wantValues(ctx) {
      const e = editor();
      const key = ctx.view ? this.c.selectedSeries : ctx.key;
      if (!e.tool.isByRange || this.wanted === key || isOff("segment-range")) return;
      this.wanted = key;
      e.valuesAt(this._on(ctx));
    }

    /** The slide was moved or zoomed: the tool and its size on it are others. */
    onSlideMoved() {
      if (!this.name) return;
      this.render();
      const shown = this.c.segmentPanelOpen && !isHeld && DV.byId("segment-tool-panel");
      const el = shown && shown.querySelector('[data-segment-set="size"] + .seg-value');
      if (el) el.textContent = sizeText(this.c);
    }

    render() {
      const { name, at, outline } = this;
      const e = editor();
      const isBrush = name === "brush" || name === "eraser";
      const isShape = name === "shape" && !!slideOf(this.c);
      const ctx = e && this.isAvailable() && (outline ? this._context(at, outline.key) : isShape ? this._context(at || [0, 0]) : isBrush && at ? this._context(at) : null);
      if (!ctx) {
        if (this.svg) this.svg.replaceChildren();
        return;
      }
      this._wantValues(ctx);
      if (!this.svg) {
        this.svg = this.doc.createElementNS(SVG, "svg");
        this.svg.setAttribute("class", "viewer-seg-tool");
        this.svg.setAttribute("aria-hidden", "true");
        this.area.appendChild(this.svg);
      }
      const add = (tag, points, className) => {
        const el = this.doc.createElementNS(SVG, tag);
        el.setAttribute("points", points.map((q) => `${q[0].toFixed(1)},${q[1].toFixed(1)}`).join(" "));
        el.setAttribute("class", className);
        return el;
      };
      const toScreen = (p) => this._toScreen(ctx, p);
      let shapes = [];
      if (isShape) {
        for (const { points, isClosed, handles = [] } of this.shapes.marks(ctx)) {
          const pairs = (list) => Array.from({ length: list.length / 2 }, (_, i) => toScreen([list[2 * i], list[2 * i + 1]]));
          for (const className of ["seg-tool-under", "seg-tool-line"]) shapes.push(add(isClosed ? "polygon" : "polyline", pairs(points), className));
          for (const [x, y] of pairs(handles)) shapes.push(add("polygon", [[x - 4, y - 4], [x + 4, y - 4], [x + 4, y + 4], [x - 4, y + 4]], "seg-tool-first"));
        }
      } else if (outline) {
        const points = [...outline.points, ...(outline.name === "polygon" ? [outline.cursor] : [])].map(toScreen);
        shapes = ["seg-tool-under", "seg-tool-line"].map((className) => add("polygon", points, className));
        if (outline.name === "polygon") {
          const [x, y] = points[0];
          shapes.push(add("polygon", [[x - 4, y - 4], [x + 4, y - 4], [x + 4, y + 4], [x - 4, y + 4]], "seg-tool-first"));
        }
      } else {
        const { image } = this._on(ctx);
        const spacing = (image.geometry ? image.geometry.spacing : ctx.slide && image.spacing) || [1, 1];
        const radius = ctx.view ? (e.radiusOn(image) * spacing[1]) / ctx.mmPerPx : this.radius(ctx, image);
        const ry = ctx.view ? radius : (radius * spacing[1]) / spacing[0];
        const [x, y] = ctx.projection.toImage(at);
        const ring = Array.from({ length: 48 }, (_, i) => ctx.projection.toScreen([x + radius * Math.cos((i * Math.PI) / 24), y + ry * Math.sin((i * Math.PI) / 24)]));
        shapes = ["seg-tool-under", "seg-tool-line"].map((className) => add("polygon", ring, className));
      }
      this.svg.replaceChildren(...shapes);
    }
  }

  // ---- the toolbar ----

  const toSlider = (size) => Math.round((100 * Math.log(Math.max(MIN_SIZE, size) / MIN_SIZE)) / Math.log(MAX_SIZE / MIN_SIZE));
  const fromSlider = (value) => MIN_SIZE * (MAX_SIZE / MIN_SIZE) ** (value / 100);

  function resize(by) {
    const e = editor();
    e.setTool({ size: Math.max(MIN_SIZE, Math.min(MAX_SIZE, e.tool.size * by)) });
  }

  // The frame that the pane shows, or one of its volume's.
  function imageShown(controller) {
    if (controller.mprController && controller.mprController.active) return DV.imageOfVolume(controller);
    const inst = controller.getSelectedImageInstance && controller.getSelectedImageInstance();
    return inst ? { sop: inst.sopInstanceUID, frame: controller.selectedFrameIndex || 0 } : null;
  }

  // "8 mm" or "20 px" on the image of the pane, "250 µm" on a slide.
  function sizeText(controller) {
    const e = editor();
    const slide = slideOf(controller);
    if (slide) {
      const tool = controller.segmentTool;
      const ctx = tool._context([0, 0]);
      if (!ctx) return "";
      const across = 2 * tool.radius(ctx);
      if (!slide.base.spacing) return `${Math.round((across * e.levelOn(slide).columns) / slide.base.columns)} px`;
      const mm = across * slide.base.spacing[1];
      return mm < 1 ? `${(mm * 1000).toFixed(mm < 0.01 ? 1 : 0)} µm` : `${mm.toFixed(mm < 10 ? 1 : 0)} mm`;
    }
    const shown = imageShown(controller);
    const metadata = shown && DV.findInstanceMetadataInStudy(controller.studyEntry.metadata, null, shown.sop);
    if (!metadata) return "";
    const image = DV.segmentationImageOf(shown.sop, shown.frame, metadata);
    const across = 2 * e.radiusOn(image);
    if (!image.geometry) return `${Math.round(across)} px`;
    const mm = across * image.geometry.spacing[1];
    return `${mm.toFixed(mm < 10 ? 1 : 0)} mm`;
  }

  // "± 40 HU": how far a grown region's values are from the point's.
  function spreadText(controller) {
    const tool = controller.segmentTool;
    const values = tool.values();
    const shown = tool.windowOf(values);
    return shown ? `± ${((shown.to - shown.from) * editor().tool.spread).toFixed(values.digits)} ${values.unit}`.trim() : "";
  }

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const isOff = (id) => !!(DV.viewerConfig && DV.viewerConfig.toolOff(id));
  const keyText = (key) => (DV.viewerConfig ? DV.viewerConfig.keyFor(key) : key);
  const KEYS = { brush: "B", eraser: "R" };

  // A slide's colors are no values to grow by, and only a slide has shapes.
  const namesFor = (controller) => NAMES.filter((name) => !isOff(`segment-${name}`) && (slideOf(controller) ? name !== "grow" : name !== "shape"));

  let isHeld = false; // a slider of the panel is being moved: it isn't made anew under the pointer

  const check = (id, isOn, text, isThere = true) => `<label class="seg-check"><input type="checkbox" data-segment-set="${id}"${isOn ? " checked" : ""}${isThere ? "" : " disabled"}> <span>${esc(text)}</span></label>`;
  const slider = (id, value, text, shown, isThere = true) => `<label class="seg-range"><span>${esc(text)}</span><input type="range" min="0" max="100" step="1" value="${value}" data-segment-set="${id}"${isThere ? "" : " disabled"}><span class="seg-value">${esc(shown)}</span></label>`;
  const button = (id, text, isOn) => `<button type="button" class="btn btn-default btn-xs" data-segment-act="${id}"${isOn ? "" : " disabled"}>${esc(text)}</button>`;

  // Which values the brush and the region keep to.
  function rangeHtml(controller, values) {
    if (isOff("segment-range")) return "";
    const { tool } = editor();
    if (!values || values.why) return values ? `<span class="seg-note">${esc(values.why)}</span>` : "";
    const shown = controller.segmentTool.windowOf(values);
    const [from, to] = tool.ranges[values.unit] || (shown ? [shown.from, shown.to] : [0, 0]);
    const field = (id, value, label) => `<input type="number" class="form-control" step="${values.digits ? "0.1" : "1"}" value="${Number(value.toFixed(values.digits))}" data-segment-set="${id}" aria-label="${esc(label)}">`;
    const fields = `<span class="seg-between">${field("from", from, t("Lowest value"))}<span>–</span>${field("to", to, t("Highest value"))}<span>${esc(values.unit)}</span>${shown ? button("window", t("As the window"), true) : ""}</span>`;
    return check("isByRange", tool.isByRange, t("Only values in a range")) + (tool.isByRange ? fields : "");
  }

  // Which size of a slide is painted at.
  function levelHtml(slide) {
    const { levelName } = DVSegmentationSlide; // eslint-disable-line no-undef
    const now = editor().levelOn(slide);
    const levels = now.sop ? slide.levels : [now, ...slide.levels];
    const options = levels.map((l) => `<option value="${l.columns},${l.rows}"${l === now ? " selected" : ""}>${esc(levelName(l, slide))}</option>`);
    return `<label class="seg-saved-as" title="${esc(t("What is painted at another magnification is another segmentation"))}"><span>${esc(t("Paints at"))}</span><select class="form-control" data-segment-set="level">${options.join("")}</select></label>`;
  }

  function paintPanel(controller) {
    const panel = DV.byId("segment-tool-panel");
    const e = editor();
    if (!panel || !e || isHeld || panel.contains(document.activeElement) && document.activeElement.matches("input[type=number]")) return;
    const name = nameOf(controller.viewerToolMode);
    const texts = labels();
    const { tool } = e;
    const key = (k) => (KEYS[k] && keyText(KEYS[k]) ? ` <kbd translate="no">${esc(keyText(KEYS[k]))}</kbd>` : "");
    const isShape = name === "shape";
    const found = e.activeFound && !!e.activeFound.record.model.isShapes === isShape ? e.activeFound : null;
    const slide = slideOf(controller);
    const values = controller.segmentTool.values();
    const isPlane = !!(controller.mprController && controller.mprController.active);
    const hasNoValues = !!(values && values.why);
    const buttons = namesFor(controller).map((n) => `<button type="button" class="btn btn-default btn-xs${n === name ? " active" : ""}" data-segment-tool="${n}" aria-pressed="${n === name}"${n === "grow" && hasNoValues ? ` disabled title="${esc(values.why)}"` : ""}>${icon(n)} <span>${esc(texts[n])}</span>${key(n)}</button>`).join("");
    const isStack = found ? e.isVolume(found.record) : true;
    const options = isShape ? () => "" : {
      brush: () => slider("size", toSlider(tool.size), t("Size"), sizeText(controller)) + (slide ? "" : check("ball", tool.ball, t("Ball: through the next slices too"), isStack)) + (found && found.segment.fraction ? check("soft", tool.soft, t("Soft edge")) : "") + (slide ? "" : rangeHtml(controller, values)),
      outline: () => check("cut", tool.cut, t("Cut out instead of filling")),
      grow: () => slider("spread", Math.round(tool.spread * 200), t("Alike"), spreadText(controller), !tool.isByRange) + check("through", tool.through, t("Through the slices too"), isStack) + rangeHtml(controller, values),
    }[name === "grow" ? "grow" : name === "freehand" || name === "polygon" ? "outline" : "brush"];
    const kinds = isShape ? `<div class="btn-group btn-group-xs" role="group" aria-label="${esc(t("Shape"))}">${DV.shapeNames().map((n) => `<button type="button" class="btn btn-default${n.id === tool.shape ? " active" : ""}" data-segment-shape="${n.id}" aria-pressed="${n.id === tool.shape}">${esc(n.label)}</button>`).join("")}</div>` : "";
    const clean = isShape || isOff("segment-cleanup") ? "" : button("islands", t("Keep the largest piece"), !!found) + button("holes", t("Fill holes"), !!found) + button("smooth", t("Smooth"), !!found) + (isPlane || slide ? "" : check("isHere", tool.isHere, t("Only on this image"), !!found));
    const between = isOff("segment-interpolate") || slide ? "" : button("between", t("Fill between slices"), !!found && isStack);
    const focused = panel.contains(document.activeElement) ? document.activeElement : null;
    const again = focused && ["data-segment-act", "data-segment-tool", "data-segment-set", "data-segment-shape"].map((a) => (focused.hasAttribute(a) ? `[${a}="${focused.getAttribute(a)}"]` : "")).find(Boolean);
    panel.innerHTML = `<label id="segment-tools-label">${esc(t("Draw segments"))}</label>
      <div class="measure-tool-grid" role="group" aria-labelledby="segment-tools-label">${buttons}</div>
      <div class="seg-options">${kinds}<div class="seg-now">${found ? `<span class="seg-dot"></span><span class="seg-text" dir="auto">${esc(found.segment.name)}</span>` : `<span class="seg-note">${esc(isShape ? t("The first shape makes a segment") : t("The first stroke makes a segment"))}</span>`}${controller.segmentTool._pen.label ? "" : button("new", t("New segment"), true)}</div>
      ${slide && !isShape ? levelHtml(slide) : ""}${options()}
      ${isShape ? "" : check("overlap", e.overlap === "allow", t("Segments may overlap"))}
      <div class="measure-panel-actions">${isOff("segment-undo") ? "" : button("undo", t("Undo"), e.canUndo) + button("redo", t("Redo"), e.canRedo)}</div>
      ${isOff("segment-copy") || isPlane || slide ? "" : `<div class="measure-panel-actions">${button("previous", t("Copy to previous image"), !!found)}${button("next", t("Copy to next image"), !!found)}</div>`}
      ${between || clean ? `<div class="measure-panel-actions">${between}${clean}</div>` : ""}
      </div><div class="measure-help">${esc(isShape ? t("Click the corners of a polygon or a line, or drag along it; a double click ends it. Shift and a click removes the shape that is there. All shapes of a segment are of one kind.") : slide ? t("Shift turns the tool around: the brush erases, an outline is cut out. Zoom in for a finer brush.") : t("Shift turns the tool around: the brush erases, an outline is cut out. Alt + wheel changes the size."))}</div>`;
    const dot = panel.querySelector(".seg-dot");
    if (dot) dot.style.backgroundColor = `rgb(${found.segment.color.join()})`;
    if (again && panel.querySelector(again)) panel.querySelector(again).focus();
  }

  /** The toolbar's button and panel, for the active pane. */
  function paint(controller) {
    const group = DV.byId("btn-tool-segment-group");
    if (!group) return;
    const tool = controller.segmentTool;
    const isThere = !!(tool && tool.isAvailable());
    group.style.display = isThere ? "" : "none";
    const name = nameOf(controller.viewerToolMode);
    const button = DV.byId("btn-tool-segment");
    button.classList.toggle("active", !!name);
    const last = name || controller.lastSegmentTool || "brush";
    if (button.getAttribute("data-shows") !== last) {
      button.setAttribute("data-shows", last);
      button.querySelector(".measure-tool-icon").innerHTML = icon(last);
    }
    if (isThere && controller.segmentPanelOpen) paintPanel(controller);
  }

  /** The panel says how things are while it is open: the segment that is drawn, what can be undone, the settings. */
  function follow(e, grid) {
    let isQueued = false;
    e.on(() => {
      if (isQueued) return;
      isQueued = true;
      window.requestAnimationFrame(() => {
        isQueued = false;
        const c = editor() === e ? grid.activeController : null;
        if (c && !c.destroyed && c.segmentPanelOpen) paintPanel(c);
      });
    });
  }

  /** Gives the pane a drawing tool; the one it has goes back to the default tool, unless `keep`. */
  function choose(controller, wanted, { keep = false } = {}) {
    const tool = controller.segmentTool;
    if (!tool || !tool.isAvailable()) return false;
    const names = namesFor(controller);
    const name = names.includes(wanted) ? wanted : names[0];
    if (!name) return false;
    const mode = `segment-${name}`;
    if (controller.viewerToolMode === mode) {
      if (!keep) controller.setViewerToolMode(controller.getDefaultToolMode());
      return true;
    }
    controller.lastSegmentTool = name;
    controller.setViewerToolMode(mode);
    return true;
  }

  const failed = (error) => {
    if (!error || !error.code) console.error("[viewer] a segment could not be changed", error);
    if (editor()) editor().setStatus((error && error.message) || String(error));
  };

  function act(id, isShape = false) {
    const e = editor();
    if (!e) return;
    try {
      if (id === "undo") e.undo();
      else if (id === "redo") e.redo();
      else if (id === "new") e.addForReader({ isShapes: isShape });
      else if (id === "next" || id === "previous") e.copyToNext(id === "next" ? 1 : -1).catch(failed);
      else if (id === "between") e.fillBetween().catch(failed);
      else if (["islands", "holes", "smooth"].includes(id)) e.clean(id, { isHere: e.tool.isHere }).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  /** Wires the button and the panel, which are the page's own; dispatch(fn): fn(the active pane). */
  function wire(dispatch, signal) {
    const on = (id, type, fn) => {
      const el = DV.byId(id);
      if (el) el.addEventListener(type, fn, signal ? { signal } : undefined);
    };
    on("btn-tool-segment", "click", () => dispatch((c) => choose(c, nameOf(c.viewerToolMode) || c.lastSegmentTool || "brush")));
    on("btn-tool-segment-toggle", "click", (event) => {
      event.stopPropagation();
      const link = DV.byId("link-tool-panel");
      if (link) link.style.display = "none";
      dispatch((c) => {
        if (!nameOf(c.viewerToolMode) && !choose(c, c.lastSegmentTool || "brush")) return;
        c.segmentPanelOpen = !c.segmentPanelOpen;
        c.updateToolSettingsVisibility();
      });
    });
    on("segment-tool-panel", "click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const name = button.getAttribute("data-segment-tool");
      if (name) dispatch((c) => choose(c, name, { keep: true }) && c.updateToolSettingsVisibility());
      else if (button.getAttribute("data-segment-act") === "window") {
        dispatch((c) => {
          const values = c.segmentTool.values();
          const shown = c.segmentTool.windowOf(values);
          if (shown) editor().setTool({ ranges: { ...editor().tool.ranges, [values.unit]: [shown.from, shown.to] } });
        });
      } else if (button.hasAttribute("data-segment-shape")) {
        editor().setTool({ shape: button.getAttribute("data-segment-shape") });
        dispatch((c) => c.segmentTool.dropUnfinished());
      } else if (button.getAttribute("data-segment-act")) dispatch((c) => act(button.getAttribute("data-segment-act"), nameOf(c.viewerToolMode) === "shape"));
    });
    // A range from two fields that are typed in, the lower one first whatever their order.
    const setRange = () => dispatch((c) => {
      const values = c.segmentTool.values();
      const read = (id) => Number.parseFloat(DV.byId("segment-tool-panel").querySelector(`[data-segment-set="${id}"]`).value);
      const range = [read("from"), read("to")].sort((a, b) => a - b);
      if (values && !values.why && range.every(Number.isFinite)) editor().setTool({ ranges: { ...editor().tool.ranges, [values.unit]: range } });
    });
    const set = (event) => {
      const el = event.target;
      const what = el.getAttribute("data-segment-set");
      const e = editor();
      if (!what || !e) return;
      isHeld = event.type === "input" && el.type === "range";
      if (what === "size") e.setTool({ size: fromSlider(Number(el.value)) });
      else if (what === "spread") e.setTool({ spread: Number(el.value) / 200 });
      else if (what === "from" || what === "to") setRange();
      else if (what === "overlap") e.setOverlap(el.checked);
      else if (what === "level") {
        const [columns, rows] = el.value.split(",").map(Number);
        dispatch((c) => slideOf(c) && e.setLevel(slideOf(c), { columns, rows }));
      }
      else e.setTool({ [what]: el.checked });
      if (isHeld) dispatch((c) => (el.parentElement.querySelector(".seg-value").textContent = what === "spread" ? spreadText(c) : sizeText(c)));
    };
    on("segment-tool-panel", "input", set);
    on("segment-tool-panel", "change", set);
    on("segment-tool-panel", "keydown", (event) => event.target.matches("input[type=range], input[type=number]") && event.key !== "Escape" && event.stopPropagation());
  }

  /** The keys of the segment commands. -> whether it was one */
  function key(controller, pressed) {
    const name = { b: "brush", r: "eraser", "segment-freehand": "freehand", "segment-polygon": "polygon", "segment-grow": "grow", "segment-shape": "shape" }[String(pressed).toLowerCase()];
    if (name) return !!controller && choose(controller, name);
    const id = { "ctrl+z": "undo", "meta+z": "undo", "ctrl+shift+z": "redo", "meta+shift+z": "redo", "ctrl+y": "redo", "segment-copy-next": "next", "segment-copy-previous": "previous", "segment-interpolate": "between", "segment-islands": "islands", "segment-holes": "holes", "segment-smooth": "smooth" }[String(pressed).toLowerCase()];
    const e = editor();
    if (!id || !e || !e.canDraw) return false;
    if (id === "undo" ? !e.canUndo : id === "redo" ? !e.canRedo : !e.active) return false;
    act(id);
    return true;
  }

  /** The reader chose a segment in the list: a tool that draws masks is no use for one of shapes, nor the other way round. */
  function suit(controller) {
    const found = editor() && editor().activeFound;
    const name = controller && nameOf(controller.viewerToolMode);
    if (!found || !name) return;
    const { isShapes } = found.record.model;
    const shown = isShapes && found.segment.shape && DV.shapeNames().find((n) => n.type === found.segment.shape);
    if (shown) editor().setTool({ shape: shown.id });
    if (!!isShapes !== (name === "shape")) choose(controller, isShapes ? "shape" : "brush", { keep: true });
  }

  /** The tools for a menu. */
  const items = (controller) => namesFor(controller).map((name) => ({ name, label: labels()[name], key: KEYS[name] || "" }));

  Object.assign(DV, { SegmentTool, segmentTools: { NAMES, items, choose, suit, paint, follow, wire, key, nameOf, labels } });
})((globalThis.DV = globalThis.DV || {}));
