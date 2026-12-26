/**
 * Drawing segments on a pane: brush, eraser, outlines that are filled or cut out, and the panel of the toolbar's Segment button. One
 * SegmentTool per pane, beside its measurement overlay, whose mapping (context().projection) it uses; what is drawn goes through the session's
 * editor (segmentation-edit.js).
 *
 *   modes of ViewportController.viewerToolMode: "segment-brush", "segment-eraser", "segment-freehand", "segment-polygon"
 *   tool.isAvailable()            whether segments can be drawn on what the pane shows
 *   tool.onMouseDown(event)       true when it took the press; the moves and the release are its own (pointer moves of the window)
 *   tool.onWheel(event)           Alt + wheel: the brush's size
 *   tool.cancel(), dropUnfinished(), finishPolygon()   as the overlay's: true when there was something
 *   DV.segmentTools               {NAMES, choose(controller, name), paint(controller), wire(dispatch), key(controller, key)}
 *
 * Shift turns a tool around while it is held at the press: the brush erases, the eraser paints, an outline is cut out.
 */
(function (DV) {
  "use strict";
  const { t } = DVI18n; // eslint-disable-line no-undef

  const NAMES = Object.freeze(["brush", "eraser", "freehand", "polygon"]);
  const MIN_SIZE = 0.002;
  const MAX_SIZE = 0.5;
  const CLOSE_PX = 8; // a click this near the first point closes a polygon
  const STEP_PX = 2; // between the points of a freehand line
  const SVG = "http://www.w3.org/2000/svg";

  const labels = () => ({ brush: t("Brush"), eraser: t("Eraser"), freehand: t("Freehand fill"), polygon: t("Polygon fill") });
  const ICONS = {
    brush: '<path d="M13.5 2.5 7 9M7 9l-1.8-.6C3.4 8.6 3.6 11 1.8 12.4c2 1.3 5.6 1 6.4-1.2z"/>',
    eraser: '<path d="M6 13h8M9.5 2.5l4 4-6.5 6.5H5l-2.5-2.5zM6 6l4 4"/>',
    freehand: '<path fill="currentColor" fill-opacity=".35" d="M3 9C2 5 6 2 9.5 3s5 5 3 8-8 2.500-9.500-2z"/>',
    polygon: '<path fill="currentColor" fill-opacity=".35" d="M2.500 6 8 2l5.500 5-2.500 6.500H4.500z"/>',
  };
  const icon = (name) => `<svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

  const editor = () => DV.segmentationEditor || null;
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
      return !!(this.stroke || this.outline);
    }

    get name() {
      return nameOf(this.c.viewerToolMode);
    }

    isAvailable() {
      const { c } = this;
      const e = editor();
      if (!e || !e.canDraw || !c.measureOverlay || c.destroyed) return false;
      if (c.slideViewport && c.slideViewport.active) return false;
      if (c.mprController && c.mprController.active) return false;
      return c.isImageSelectionActive();
    }

    // The image at a place of the pane, in the overlay's terms, or null: none, or another is on the screen than the one that is selected.
    _context(s, key = null) {
      const { c } = this;
      const overlay = c.measureOverlay;
      const tiles = overlay && overlay._tiles();
      if (!overlay || !c.studyEntry) return null;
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
        if (ctx && ctx.mode !== "2d") return null;
        const inst = c.getSelectedImageInstance();
        if (ctx && c._drawnKey !== c._frameKey(inst, c.selectedFrameIndex || 0)) ctx = null;
      }
      if (!ctx) return null;
      ctx.key = `${ctx.sopUid}/${ctx.frameIndex}`;
      return key && ctx.key !== key ? null : ctx;
    }

    _on(ctx) {
      return { entry: this.c.studyEntry, series: this.c.selectedSeries, image: DV.segmentationImageOf(ctx.sopUid, ctx.frameIndex, ctx.metadata) };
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
      const ctx = this._context(s);
      if (!ctx) return true; // a gap between tiles, or an image that isn't there yet: the press is the tool's all the same
      if (this.c.stopMultiframePlayback) this.c.stopMultiframePlayback();
      const e = editor();
      const turned = event.shiftKey;
      const isOutline = name === "freehand" || name === "polygon";
      const erase = isOutline ? e.tool.cut !== turned : (name === "eraser") !== turned;
      const options = { erase, label: this._pen.label || null, extension: this._pen.extension || null };
      const p = ctx.projection.toImage(s);
      if (isOutline) {
        const why = e.whyNot(this._on(ctx), options);
        if (why) {
          e.setStatus(why);
          return true;
        }
        this.outline = { name, points: [p], options, key: ctx.key, cursor: p, last: s };
        this.render();
        return true;
      }
      const stroke = e.beginStroke(this._on(ctx), options);
      if (!stroke) return true;
      this.stroke = { stroke, last: p, key: ctx.key, brush: { radius: e.radiusOn(stroke.image), ball: e.tool.ball } };
      stroke.line(p, p, this.stroke.brush);
      this.render();
      return true;
    }

    _corner(s) {
      const { outline } = this;
      const ctx = this._context(s, outline.key);
      if (!ctx) return void this.dropUnfinished();
      const first = ctx.projection.toScreen(outline.points[0]);
      if (outline.points.length >= 3 && Math.hypot(first[0] - s[0], first[1] - s[1]) <= CLOSE_PX) return void this.finishPolygon();
      outline.cursor = ctx.projection.toImage(s);
      outline.points.push(outline.cursor);
      this.render();
    }

    _move(event) {
      const { name } = this;
      if (!name && !this.stroke && !this.outline) return;
      const isOver = this.area.contains(event.target);
      if (!isOver && !this.stroke && !this.outline) {
        if (this.at) {
          this.at = null;
          this.render();
        }
        return;
      }
      const s = this.c.measureOverlay ? this.c.measureOverlay._local(event) : null;
      if (!s) return;
      this.at = s;
      if (this.stroke) {
        if (event.buttons === 0) return void this._endStroke();
        const ctx = this._context(s, this.stroke.key);
        // Another image is there now: what was drawn on the one before stays.
        if (!ctx) return void this._endStroke();
        const p = ctx.projection.toImage(s);
        this.stroke.stroke.line(this.stroke.last, p, this.stroke.brush);
        this.stroke.last = p;
      } else if (this.outline) {
        const ctx = this._context(s, this.outline.key);
        if (!ctx) return void this.dropUnfinished();
        const p = ctx.projection.toImage(s);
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
      if (this.stroke) this._endStroke();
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
      if (!this.outline || this.outline.name !== "polygon") return false;
      this._endOutline();
      return true;
    }

    dropUnfinished() {
      const { stroke, outline } = this;
      if (!stroke && !outline) return false;
      this.stroke = null;
      this.outline = null;
      if (stroke) stroke.stroke.abort();
      this.render();
      return true;
    }

    cancel() {
      return this.dropUnfinished();
    }

    /** Backspace while a polygon is drawn: its last corner goes. */
    dropCorner() {
      if (!this.outline || this.outline.name !== "polygon") return false;
      this.outline.points.pop();
      if (!this.outline.points.length) this.outline = null;
      this.render();
      return true;
    }

    onWheel(event) {
      const { name } = this;
      if (!event.altKey || (name !== "brush" && name !== "eraser") || !this.isAvailable()) return false;
      const delta = event.deltaY || event.deltaX;
      if (delta) resize(delta > 0 ? 1 / 1.12 : 1.12);
      this.render();
      return true;
    }

    // ---- what is drawn of the tool itself ----

    render() {
      const { name, at, outline } = this;
      const e = editor();
      const isBrush = name === "brush" || name === "eraser";
      const ctx = e && this.isAvailable() && (outline ? this._context(at, outline.key) : isBrush && at ? this._context(at) : null);
      if (!ctx) {
        if (this.svg) this.svg.replaceChildren();
        return;
      }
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
      const { toScreen } = ctx.projection;
      let shapes = [];
      if (outline) {
        const points = [...outline.points, ...(outline.name === "polygon" ? [outline.cursor] : [])].map(toScreen);
        shapes = ["seg-tool-under", "seg-tool-line"].map((className) => add("polygon", points, className));
        if (outline.name === "polygon") {
          const [x, y] = points[0];
          shapes.push(add("polygon", [[x - 4, y - 4], [x + 4, y - 4], [x + 4, y + 4], [x - 4, y + 4]], "seg-tool-first"));
        }
      } else {
        const { image } = this._on(ctx);
        const radius = e.radiusOn(image);
        const spacing = image.geometry ? image.geometry.spacing : [1, 1];
        const ry = (radius * spacing[1]) / spacing[0];
        const [x, y] = ctx.projection.toImage(at);
        const ring = Array.from({ length: 48 }, (_, i) => toScreen([x + radius * Math.cos((i * Math.PI) / 24), y + ry * Math.sin((i * Math.PI) / 24)]));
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

  // "8 mm" or "20 px" on the image of the pane.
  function sizeText(controller) {
    const e = editor();
    const inst = controller.getSelectedImageInstance && controller.getSelectedImageInstance();
    const metadata = inst && controller.findInstanceMetadataBySop(inst.seriesInstanceUID, inst.sopInstanceUID);
    if (!metadata) return "";
    const image = DV.segmentationImageOf(inst.sopInstanceUID, controller.selectedFrameIndex || 0, metadata);
    const across = 2 * e.radiusOn(image);
    if (!image.geometry) return `${Math.round(across)} px`;
    const mm = across * image.geometry.spacing[1];
    return `${mm.toFixed(mm < 10 ? 1 : 0)} mm`;
  }

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const isOff = (id) => !!(DV.viewerConfig && DV.viewerConfig.toolOff(id));
  const keyText = (key) => (DV.viewerConfig ? DV.viewerConfig.keyFor(key) : key);
  const KEYS = { brush: "B", eraser: "R" };

  let isHeld = false; // a slider of the panel is being moved: it isn't made anew under the pointer

  function paintPanel(controller) {
    const panel = DV.byId("segment-tool-panel");
    const e = editor();
    if (!panel || !e || isHeld) return;
    const name = nameOf(controller.viewerToolMode);
    const texts = labels();
    const key = (k) => (KEYS[k] && keyText(KEYS[k]) ? ` <kbd translate="no">${esc(keyText(KEYS[k]))}</kbd>` : "");
    const buttons = NAMES.filter((n) => !isOff(`segment-${n}`)).map((n) => `<button type="button" class="btn btn-default btn-xs${n === name ? " active" : ""}" data-segment-tool="${n}" aria-pressed="${n === name}">${icon(n)} <span>${esc(texts[n])}</span>${key(n)}</button>`).join("");
    const found = e.activeFound;
    const check = (id, isOn, text) => `<label class="seg-check"><input type="checkbox" data-segment-set="${id}"${isOn ? " checked" : ""}> <span>${esc(text)}</span></label>`;
    const isOutline = name === "freehand" || name === "polygon";
    const act = (id, text, isOn) => `<button type="button" class="btn btn-default btn-xs" data-segment-act="${id}"${isOn ? "" : " disabled"}>${esc(text)}</button>`;
    panel.innerHTML = `<label id="segment-tools-label">${esc(t("Draw segments"))}</label>
      <div class="measure-tool-grid" role="group" aria-labelledby="segment-tools-label">${buttons}</div>
      <div class="seg-options"><div class="seg-now">${found ? `<span class="seg-dot"></span><span class="seg-text" dir="auto">${esc(found.segment.name)}</span>` : `<span class="seg-note">${esc(t("The first stroke makes a segment"))}</span>`}${act("new", t("New segment"), true)}</div>
      <label class="seg-range"><span>${esc(t("Size"))}</span><input type="range" min="0" max="100" step="1" value="${toSlider(e.tool.size)}" data-segment-set="size"${isOutline ? " disabled" : ""}><span class="seg-value">${esc(sizeText(controller))}</span></label>
      ${isOutline ? check("cut", e.tool.cut, t("Cut out instead of filling")) : check("ball", e.tool.ball, t("Ball: through the next slices too"))}
      ${check("overlap", e.overlap === "allow", t("Segments may overlap"))}
      <div class="measure-panel-actions">${isOff("segment-undo") ? "" : act("undo", t("Undo"), e.canUndo) + act("redo", t("Redo"), e.canRedo)}</div>
      ${isOff("segment-copy") ? "" : `<div class="measure-panel-actions">${act("previous", t("Copy to previous image"), !!found)}${act("next", t("Copy to next image"), !!found)}</div>`}
      </div><div class="measure-help">${esc(t("Shift turns the tool around: the brush erases, an outline is cut out. Alt + wheel changes the size."))}</div>`;
    const dot = panel.querySelector(".seg-dot");
    if (dot) dot.style.backgroundColor = `rgb(${found.segment.color.join()})`;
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

  /** Gives the pane a drawing tool; the one it has goes back to the default tool, unless `keep`. */
  function choose(controller, wanted, { keep = false } = {}) {
    const tool = controller.segmentTool;
    if (!tool || !tool.isAvailable()) return false;
    const there = (n) => NAMES.includes(n) && !isOff(`segment-${n}`);
    const name = there(wanted) ? wanted : NAMES.find(there);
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

  function act(id) {
    const e = editor();
    if (!e) return;
    try {
      if (id === "undo") e.undo();
      else if (id === "redo") e.redo();
      else if (id === "new") e.addForReader();
      else if (id === "next" || id === "previous") e.copyToNext(id === "next" ? 1 : -1).catch(failed);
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
      else if (button.getAttribute("data-segment-act")) act(button.getAttribute("data-segment-act"));
    });
    const set = (event) => {
      const el = event.target;
      const what = el.getAttribute("data-segment-set");
      const e = editor();
      if (!what || !e) return;
      isHeld = event.type === "input" && el.type === "range";
      if (what === "size") e.setTool({ size: fromSlider(Number(el.value)) });
      else if (what === "overlap") e.setOverlap(el.checked);
      else e.setTool({ [what]: el.checked });
      if (isHeld) dispatch((c) => (el.parentElement.querySelector(".seg-value").textContent = sizeText(c)));
    };
    on("segment-tool-panel", "input", set);
    on("segment-tool-panel", "change", set);
    on("segment-tool-panel", "keydown", (event) => event.target.matches("input[type=range]") && event.stopPropagation());
  }

  /** The keys of the segment commands. -> whether it was one */
  function key(controller, pressed) {
    const name = { b: "brush", r: "eraser", "segment-freehand": "freehand", "segment-polygon": "polygon" }[String(pressed).toLowerCase()];
    if (name) return !!controller && choose(controller, name);
    const id = { "ctrl+z": "undo", "meta+z": "undo", "ctrl+shift+z": "redo", "meta+shift+z": "redo", "ctrl+y": "redo", "segment-copy-next": "next", "segment-copy-previous": "previous" }[String(pressed).toLowerCase()];
    const e = editor();
    if (!id || !e || !e.canDraw) return false;
    if (id === "undo" ? !e.canUndo : id === "redo" ? !e.canRedo : !e.active) return false;
    act(id);
    return true;
  }

  /** The tools for a menu. */
  const items = () => NAMES.map((name) => ({ name, label: labels()[name], key: KEYS[name] || "" }));

  Object.assign(DV, { SegmentTool, segmentTools: { NAMES, items, choose, paint, wire, key, nameOf, labels } });
})((globalThis.DV = globalThis.DV || {}));
