/**
 * DVSlideHud - the overlay of a whole slide pane (docs/viewer.md): magnification and scanned objective, the level in use
 * (auto or pinned), the focal plane and optical path pickers, a scale bar, an overview inset and the LABEL / OVERVIEW
 * buttons. It lives in the pane's `.slide-hud` markup (src/shell/markup.js) and follows the slide viewport's draws.
 *
 *   new SlideHud({ root, slideViewport, source, studyUid, seriesUid, isLossy?, trayLine? })
 *       root            the pane element (its own document and window are used: the pane may be on another screen)
 *       slideViewport   the pane's SlideViewport (slide-viewport.js), open
 *       source          the StudySource (studies.render, for the LABEL / OVERVIEW pop-over)
 *       studyUid, seriesUid   of the slide
 *       isLossy(sop)    whether that instance was compressed with loss
 *       countState()    the pane's count (MeasurementOverlay.countState(): {classes: [{name, color, n}], current, total})
 *                       or null
 *       trayLine()      the slide line ({ text, title }: "Slide 2/5 · H&E") when the study has 2+ slides, else null
 *   update()            the lines, the scale bar and the inset follow the viewport's camera (called after every draw)
 *   updateCount()       the count line follows the count points (the measurement overlay calls it on every paint)
 *   destroy()           the overlay is emptied and hidden, a pop-over closed
 *
 * Lines (top right): `[data-hud-menu="slideTray"]` the slide line (the pane's slide tray menu: previous / next slide, the
 * study's slides, show the tray), only with 2+ slides in the study; `.slide-mag` "≈ 12×" and `.slide-objective` "scanned 40×" (two elements; the objective only when the
 * slide gives ObjectiveLensPower, the magnification only with PixelSpacing), `.slide-lossy` when a level is stored with loss; `[data-hud-menu="slideLevel"]` "Level 2/4
 * (1/16) · Auto" ("· Pinned" when a level is pinned); `[data-hud-menu="slideFocal"]` "Focal plane 1/2" and
 * `[data-hud-menu="slidePath"]` "Optical path: <description or identifier>", each only with more than one;
 * `[data-hud-menu="slideCount"]` "Count: 12 · 3 · 0 · 0" (each class's points, in its colour, the class in use underlined),
 * once the slide has a count point or Count is the pane's tool. The four open their menu through the pane's HUD menu click (viewport-grid.js, viewport-context-menu.js).
 *
 * The overview inset (bottom right) is the coarsest level drawn small from the tiles the viewport has cached (never a
 * request of its own) with the view as an outline; a click centres the camera there.
 *
 * LABEL and OVERVIEW: a button for each one the slide has. The LABEL may carry identifying text, so nothing fetches,
 * renders or caches it before its button is pressed: a press renders frame 0 of that instance (studies.render) into a
 * pop-over; closing the pop-over drops the image and its object URL.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVSlideHud = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const SCALE_BAR_MAX_CSS_PX = 120;
  const INSET_MAX_WIDTH = 150;
  const INSET_MAX_HEIGHT = 110;
  const EXTRA_RENDER_SIZE = 768;
  const EXTRA_LABELS = Object.freeze({ LABEL: "Label", OVERVIEW: "Overview" });
  const SVG_NS = "http://www.w3.org/2000/svg";
  // What the pop-over of a LABEL or OVERVIEW says, in the language in use.
  const extraTexts = (kind) =>
    kind === "LABEL"
      ? { name: t("Label"), close: t("Close the label"), failed: t("The label could not be shown"), failedBecause: (reason) => t("The label could not be shown: {reason}", { reason }) }
      : { name: t("Overview"), close: t("Close the overview"), failed: t("The overview could not be shown"), failedBecause: (reason) => t("The overview could not be shown: {reason}", { reason }) };

  const model = () => globalThis.DVSlideModel;
  class SlideHud {
    constructor({ root, slideViewport, source, studyUid, seriesUid = null, isLossy = () => false, countState = () => null, trayLine = () => null }) {
      this.root = root;
      this.sv = slideViewport;
      this.source = source;
      this.studyUid = studyUid;
      this.seriesUid = seriesUid;
      this.isLossy = isLossy;
      this.countState = countState;
      this.trayLine = trayLine;
      this.doc = root.ownerDocument;
      this.win = this.doc.defaultView || globalThis;
      this.el = root.querySelector(".slide-hud");
      this._pop = null;
      this._insetKey = null;
      this._destroyed = false;
      if (!this.el) throw new Error("SlideHud: the pane has no .slide-hud markup");
      // A rule may have put a line of it in another corner of the pane (src/config/overlay.js).
      const q = (selector) => this.el.querySelector(selector) || root.querySelector(selector);
      this.lines = q(".slide-hud-lines");
      this.magRow = q(".slide-hud-mag-row");
      this.magEl = q(".slide-mag");
      this.objectiveEl = q(".slide-objective");
      this.lossyEl = q(".slide-lossy");
      this.trayEl = q('[data-hud-menu="slideTray"]');
      this.levelEl = q('[data-hud-menu="slideLevel"]');
      this.focalEl = q('[data-hud-menu="slideFocal"]');
      this.pathEl = q('[data-hud-menu="slidePath"]');
      this.countEl = q('[data-hud-menu="slideCount"]');
      this.extrasEl = q(".slide-extras");
      this.extraButtons = Array.from(this.el.querySelectorAll(".slide-extra-btn"));
      this.scaleEl = q(".slide-scalebar");
      this.insetEl = q(".slide-inset");
      this.insetCanvas = q(".slide-inset-canvas");
      this.insetView = q(".slide-inset-view");
      this._onInsetClick = (event) => this._handleInsetClick(event);
      this._onInsetKey = (event) => this._handleInsetKey(event);
      this._onInteract = (event) => {
        if (event.target && event.target.closest && event.target.closest("button, .slide-inset, .slide-extra-pop")) event.stopPropagation();
      };
      this._onExtraClick = (event) => {
        const button = event.target.closest(".slide-extra-btn");
        if (button) this._toggleExtra(button.getAttribute("data-extra"));
      };
      this.insetEl.addEventListener("click", this._onInsetClick);
      this.insetEl.addEventListener("keydown", this._onInsetKey);
      this.extrasEl.addEventListener("click", this._onExtraClick);
      // A press on the overlay is not a tool drag on the slide (the same as the pane's other HUD values).
      this.el.addEventListener("mousedown", this._onInteract);
      this.el.addEventListener("pointerdown", this._onInteract);
      this._layoutInset();
      this.el.classList.remove("hidden");
      this._unsubscribe = this.sv.onChange(() => this.update());
      this.update();
    }

    get popOver() {
      return this._pop ? this._pop.node : null;
    }

    _layoutInset() {
      const base = this.sv.slide.base;
      const aspect = base.columns / base.rows;
      let width = INSET_MAX_WIDTH;
      let height = width / aspect;
      if (height > INSET_MAX_HEIGHT) {
        height = INSET_MAX_HEIGHT;
        width = height * aspect;
      }
      width = Math.max(8, Math.round(width));
      height = Math.max(8, Math.round(height));
      const dpr = Number(this.win.devicePixelRatio) > 0 ? Number(this.win.devicePixelRatio) : 1;
      this.insetEl.style.width = `${width}px`;
      this.insetEl.style.height = `${height}px`;
      this.insetCanvas.width = Math.round(width * dpr);
      this.insetCanvas.height = Math.round(height * dpr);
      this.insetView.setAttribute("viewBox", `0 0 ${base.columns} ${base.rows}`);
      this.insetView.setAttribute("preserveAspectRatio", "none");
      this._insetKey = null;
    }

    update() {
      if (this._destroyed || !this.sv.active) return;
      const M = model();
      const slide = this.sv.slide;
      const camera = this.sv.camera;
      // magnification and scanned objective
      const mag = M.magnification(slide, camera);
      const magText = mag == null ? "" : M.formatMagnification(mag);
      const objective = slide.objectiveLensPower;
      // The pane's markup is never taken out: a node not in use is hidden (the next slide of this pane needs it all).
      this.magEl.hidden = !magText;
      if (magText) this.magEl.textContent = magText;
      const hasObjective = objective != null && Number.isFinite(Number(objective));
      this.objectiveEl.hidden = !hasObjective;
      if (hasObjective) this.objectiveEl.textContent = t("scanned {power}×", { power: Number(objective) });
      const lossy = slide.levels.map((level) => M.levelOfPath(level, this.sv.opticalPath)).some((own) => own && this.isLossy(own.level.sop));
      this.lossyEl.hidden = !lossy;
      this.magRow.hidden = !magText && !hasObjective && !lossy;
      // the slide of the study's slides
      const tray = this.trayEl ? this.trayLine() : null;
      if (this.trayEl) {
        this.trayEl.hidden = !tray;
        if (tray) {
          if (this.trayEl.textContent !== tray.text) this.trayEl.textContent = tray.text;
          this.trayEl.title = tray.title;
        }
      }
      // the level in use
      const levels = slide.levels;
      const pinned = this.sv.pinnedLevel;
      const index = this.sv.levelIndex;
      this.levelEl.textContent = pinned == null
          ? t("Level {index}/{count} ({ratio}) · Auto", { index: index + 1, count: levels.length, ratio: M.levelRatioLabel(levels[index]) })
          : t("Level {index}/{count} ({ratio}) · Pinned", { index: index + 1, count: levels.length, ratio: M.levelRatioLabel(levels[index]) });
      this.levelEl.title = t("Level in use: show a level at its own resolution and keep it, or back to automatic");
      // focal plane and optical path
      const planes = M.focalPlanesOf(slide, this.sv.opticalPath);
      this.focalEl.hidden = planes <= 1;
      if (planes > 1) {
        this.focalEl.textContent = t("Focal plane {index}/{count}", { index: this.sv.focalPlane + 1, count: planes });
        this.focalEl.title = t("Focal plane: choose another");
      }
      const paths = M.opticalPathsOf(slide);
      this.pathEl.hidden = paths.length <= 1;
      if (paths.length > 1) {
        const path = paths[this.sv.opticalPath] || {};
        // A long description is cut short on screen (CSS): its full text is the button's name and tooltip.
        const name = path.description || path.identifier || this.sv.opticalPath + 1;
        const choose = t("Optical path: {name}: choose another", { name });
        this.pathEl.textContent = t("Optical path: {name}", { name });
        this.pathEl.setAttribute("aria-label", choose);
        this.pathEl.title = choose;
      }
      const extras = this._extraKinds();
      for (const button of this.extraButtons) button.hidden = !extras.includes(button.getAttribute("data-extra"));
      this.extrasEl.hidden = !extras.length;
      this.updateCount();
      this._updateScaleBar(M, slide, camera);
      this._updateInset();
    }

    updateCount() {
      const el = this.countEl;
      if (!el || this._destroyed) return;
      let state = null;
      try {
        state = this.countState();
      } catch (err) {
        state = null;
      }
      el.hidden = !state || !(state.total > 0 || state.active);
      if (el.hidden) return;
      const key = JSON.stringify(state.classes.map((c) => [c.name, c.color, c.n, c.current]));
      if (key === this._countKey) return;
      this._countKey = key;
      while (el.firstChild) el.removeChild(el.firstChild);
      el.appendChild(this.doc.createTextNode(`${t("Count:")} `));
      state.classes.forEach((c, i) => {
        if (i) el.appendChild(this.doc.createTextNode(" · "));
        const n = this.doc.createElement("span");
        n.className = `slide-count-n${c.current ? " current" : ""}`;
        n.style.color = c.color;
        n.textContent = String(c.n);
        el.appendChild(n);
      });
      const parts = state.classes.map((c) => t("{name}: {n}", { name: c.name, n: c.n })).join(", ");
      const label = t("Count: {classes}: choose the class, rename or clear one", { classes: parts });
      el.setAttribute("aria-label", label);
      el.title = label;
    }

    _extraKinds() {
      const kinds = new Set();
      for (const extra of this.sv.slide.extras || []) if (extra && EXTRA_LABELS[extra.kind]) kinds.add(extra.kind);
      return [...kinds];
    }

    _updateScaleBar(M, slide, camera) {
      const bar = M.scaleBar(slide, camera, SCALE_BAR_MAX_CSS_PX);
      if (!bar) {
        this.scaleEl.hidden = true;
        return;
      }
      this.scaleEl.hidden = false;
      this.scaleEl.style.width = `${Math.max(1, Math.round(bar.px))}px`;
      if (this.scaleEl.textContent !== bar.label) this.scaleEl.textContent = bar.label;
    }

    _updateInset() {
      // The inset's tiles change when the document's cache does (an arrival, an eviction: its version, not its size, which
      // stays the same while a full cache swaps tiles), or when the plane, path, window or invert does.
      const win = this.sv.window;
      const key = [this.sv.cache ? this.sv.cache.version : 0, this.sv.focalPlane, this.sv.opticalPath, win ? `${win.center}/${win.width}` : "", this.sv.invert ? "inverted" : ""].join("|");
      if (key !== this._insetKey) {
        this._insetKey = key;
        if (this.sv.drawOverview(this.insetCanvas) < 0) this._neutralInset();
      }
      const width = this.sv.area.clientWidth;
      const height = this.sv.area.clientHeight;
      const corners = [[0, 0], [width, 0], [width, height], [0, height]].map((p) => this.sv.screenToBase(p));
      const points = corners.map(([x, y]) => `${Number(x.toFixed(1))},${Number(y.toFixed(1))}`).join(" ");
      let polygon = this.insetView.firstElementChild;
      if (!polygon) {
        polygon = this.doc.createElementNS(SVG_NS, "polygon");
        polygon.setAttribute("class", "slide-inset-rect");
        polygon.setAttribute("vector-effect", "non-scaling-stroke");
        this.insetView.appendChild(polygon);
      }
      if (polygon.getAttribute("points") !== points) polygon.setAttribute("points", points);
    }

    // No overview could be drawn (no shared GPU context, or a huge coarsest level): a plain grey frame with the outline on it.
    _neutralInset() {
      const ctx = this.insetCanvas.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = "#3a4048";
      ctx.fillRect(0, 0, this.insetCanvas.width, this.insetCanvas.height);
    }

    _handleInsetClick(event) {
      if (!this.sv.active) return;
      event.stopPropagation();
      const rect = this.insetCanvas.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return;
      const base = this.sv.slide.base;
      const fx = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const fy = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
      this.sv.centerOn(fx * base.columns, fy * base.rows);
    }

    // The inset from the keyboard: an arrow key moves the view a tenth of the slide that way (Shift: a half). The pane's
    // own arrow keys (image navigation) do not see it.
    _handleInsetKey(event) {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!step || !this.sv.active || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const base = this.sv.slide.base;
      const camera = this.sv.camera;
      const f = event.shiftKey ? 0.5 : 0.1;
      const clamp = (v, max) => Math.min(max, Math.max(0, v));
      this.sv.centerOn(clamp(camera.centerX + step[0] * f * base.columns, base.columns), clamp(camera.centerY + step[1] * f * base.rows, base.rows));
    }

    // ---- LABEL / OVERVIEW ----

    _toggleExtra(kind) {
      if (this._pop && this._pop.kind === kind) {
        this._closePop();
        return;
      }
      this._openExtra(kind);
    }

    // The instance is rendered only now, on the user's press.
    _openExtra(kind) {
      this._closePop();
      const extra = (this.sv.slide.extras || []).find((e) => e && e.kind === kind);
      if (!extra || !extra.sopInstanceUid) return;
      const doc = this.doc;
      const texts = extraTexts(kind);
      const node = doc.createElement("div");
      node.className = "slide-extra-pop";
      node.setAttribute("role", "dialog");
      node.setAttribute("aria-label", texts.name);
      node.tabIndex = -1;
      const head = doc.createElement("div");
      head.className = "slide-extra-head";
      const title = doc.createElement("span");
      title.textContent = texts.name;
      const close = doc.createElement("button");
      close.type = "button";
      close.className = "slide-extra-close";
      close.setAttribute("aria-label", texts.close);
      close.textContent = "×";
      close.addEventListener("click", () => this._closePop());
      head.append(title, close);
      const body = doc.createElement("div");
      body.className = "slide-extra-body";
      body.textContent = t("Loading…");
      node.append(head, body);
      node.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          this._closePop();
        }
      });
      this.el.appendChild(node);
      const pop = { kind, node, requestId: null, url: null, image: null };
      this._pop = pop;
      node.focus();
      const request = this.source.wsRequest("studies.render", {
        studyInstanceUID: this.studyUid,
        seriesInstanceUID: this.seriesUid,
        sopInstanceUID: extra.sopInstanceUid,
        frameIndex: 0,
        format: "png",
        viewportWidth: EXTRA_RENDER_SIZE,
        viewportHeight: EXTRA_RENDER_SIZE,
        autoLevel: false,
      });
      pop.requestId = request.requestId || null;
      request.then(
        (response) => {
          if (this._pop !== pop) return;
          pop.requestId = null;
          if (!response || !(response.dataBytes instanceof Uint8Array) || !response.dataBytes.length) {
            body.textContent = texts.failed;
            return;
          }
          const url = this.win.URL.createObjectURL(new this.win.Blob([response.dataBytes], { type: response.mimeType || "image/png" }));
          const image = doc.createElement("img");
          image.alt = texts.name;
          image.src = url;
          pop.url = url;
          pop.image = image;
          body.replaceChildren(image);
        },
        (error) => {
          if (this._pop !== pop || (error && (error.code === "CANCELLED" || error.name === "AbortError"))) return;
          pop.requestId = null;
          body.textContent = texts.failedBecause((error && error.message) || error);
        }
      );
    }

    // Closing drops the rendered image (its object URL is revoked, the <img> emptied) and a request still pending.
    _closePop() {
      const pop = this._pop;
      if (!pop) return;
      this._pop = null;
      if (pop.requestId && this.source && typeof this.source.cancel === "function") this.source.cancel([pop.requestId]);
      if (pop.image) pop.image.removeAttribute("src");
      if (pop.url) this.win.URL.revokeObjectURL(pop.url);
      pop.node.remove();
    }

    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this._closePop();
      if (this._unsubscribe) this._unsubscribe();
      this.insetEl.removeEventListener("click", this._onInsetClick);
      this.insetEl.removeEventListener("keydown", this._onInsetKey);
      this.extrasEl.removeEventListener("click", this._onExtraClick);
      this.el.removeEventListener("mousedown", this._onInteract);
      this.el.removeEventListener("pointerdown", this._onInteract);
      this.el.classList.add("hidden");
      this.magEl.textContent = "";
      this.levelEl.textContent = "";
      if (this.trayEl) {
        this.trayEl.textContent = "";
        this.trayEl.hidden = true;
      }
      this.insetView.replaceChildren();
    }
  }

  return Object.freeze({ SlideHud, EXTRA_LABELS });
});
