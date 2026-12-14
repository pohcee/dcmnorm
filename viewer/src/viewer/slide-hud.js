/**
 * DVSlideHud - the overlay of a whole slide pane (docs/viewer.md): magnification and scanned objective, the level in use
 * (auto or pinned), the focal plane and optical path pickers, a scale bar, an overview inset and the LABEL / OVERVIEW
 * buttons. It lives in the pane's `.slide-hud` markup (app/index.html) and follows the slide viewport's draws.
 *
 *   new SlideHud({ root, slideViewport, source, studyUid, seriesUid })
 *       root            the pane element (its own document and window are used: the pane may be on another screen)
 *       slideViewport   the pane's SlideViewport (slide-viewport.js), open
 *       source          the StudySource (studies.render, for the LABEL / OVERVIEW pop-over)
 *       studyUid, seriesUid   of the slide
 *   update()            the lines, the scale bar and the inset follow the viewport's camera (called after every draw)
 *   destroy()           the overlay is emptied and hidden, a pop-over closed
 *
 * Lines (top right): `.slide-mag` "≈ 12×" and `.slide-objective` "scanned 40×" (two elements; the objective only when the
 * slide gives ObjectiveLensPower, the magnification only with PixelSpacing); `[data-hud-menu="slideLevel"]` "Level 2/4
 * (1/16) · Auto" ("· Pinned" when a level is pinned); `[data-hud-menu="slideFocal"]` "Focal plane 1/2" and
 * `[data-hud-menu="slidePath"]` "Optical path: <description or identifier>", each only with more than one. The three
 * open their menu through the pane's HUD menu click (viewport-grid.js, viewport-context-menu.js).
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

  const SCALE_BAR_MAX_CSS_PX = 120;
  const INSET_MAX_WIDTH = 150;
  const INSET_MAX_HEIGHT = 110;
  const EXTRA_RENDER_SIZE = 768;
  const EXTRA_LABELS = Object.freeze({ LABEL: "Label", OVERVIEW: "Overview" });
  const SVG_NS = "http://www.w3.org/2000/svg";

  const model = () => globalThis.DVSlideModel;
  const same = (a, b) => a.length === b.length && a.every((node, i) => node === b[i]);

  // `parent` holds exactly `nodes`, in that order (touched only when it differs: a button the pointer is on stays).
  function setChildren(parent, nodes) {
    if (!same(Array.from(parent.children), nodes)) parent.replaceChildren(...nodes);
  }

  class SlideHud {
    constructor({ root, slideViewport, source, studyUid, seriesUid = null }) {
      this.root = root;
      this.sv = slideViewport;
      this.source = source;
      this.studyUid = studyUid;
      this.seriesUid = seriesUid;
      this.doc = root.ownerDocument;
      this.win = this.doc.defaultView || globalThis;
      this.el = root.querySelector(".slide-hud");
      this._pop = null;
      this._popToken = 0;
      this._insetKey = null;
      this._destroyed = false;
      if (!this.el) throw new Error("SlideHud: the pane has no .slide-hud markup");
      const q = (selector) => this.el.querySelector(selector);
      this.lines = q(".slide-hud-lines");
      this.magRow = q(".slide-hud-mag-row");
      this.magEl = q(".slide-mag");
      this.objectiveEl = q(".slide-objective");
      this.levelEl = q('[data-hud-menu="slideLevel"]');
      this.focalEl = q('[data-hud-menu="slideFocal"]');
      this.pathEl = q('[data-hud-menu="slidePath"]');
      this.extrasEl = q(".slide-extras");
      this.extraButtons = Array.from(this.el.querySelectorAll(".slide-extra-btn"));
      this.scaleEl = q(".slide-scalebar");
      this.insetEl = q(".slide-inset");
      this.insetCanvas = q(".slide-inset-canvas");
      this.insetView = q(".slide-inset-view");
      this._onInsetClick = (event) => this._handleInsetClick(event);
      this._onInteract = (event) => {
        if (event.target && event.target.closest && event.target.closest("button, .slide-inset, .slide-extra-pop")) event.stopPropagation();
      };
      this._onExtraClick = (event) => {
        const button = event.target.closest(".slide-extra-btn");
        if (button) this._toggleExtra(button.getAttribute("data-extra"));
      };
      this.insetEl.addEventListener("click", this._onInsetClick);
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
      const rowNodes = [];
      if (magText) {
        this.magEl.textContent = magText;
        rowNodes.push(this.magEl);
      }
      if (objective != null && Number.isFinite(Number(objective))) {
        this.objectiveEl.textContent = `scanned ${Number(objective)}×`;
        rowNodes.push(this.objectiveEl);
      }
      setChildren(this.magRow, rowNodes);
      // the level in use
      const levels = slide.levels;
      const pinned = this.sv.pinnedLevel;
      const index = this.sv.levelIndex;
      const ratio = String(Number(Number(levels[index].scaleX).toPrecision(3)));
      this.levelEl.textContent = `Level ${index + 1}/${levels.length} (1/${ratio}) · ${pinned == null ? "Auto" : "Pinned"}`;
      this.levelEl.title = "Level in use: pin a level, or back to automatic";
      // focal plane and optical path
      const planes = slide.focalPlanes || 1;
      const paths = this._paths();
      const nodes = [this.magRow, this.levelEl];
      if (planes > 1) {
        this.focalEl.textContent = `Focal plane ${this.sv.focalPlane + 1}/${planes}`;
        this.focalEl.title = "Focal plane: choose another";
        this.focalEl.hidden = false;
        nodes.push(this.focalEl);
      }
      if (paths.length > 1) {
        const path = paths[this.sv.opticalPath] || {};
        this.pathEl.textContent = `Optical path: ${path.description || path.identifier || this.sv.opticalPath + 1}`;
        this.pathEl.title = "Optical path: choose another";
        this.pathEl.hidden = false;
        nodes.push(this.pathEl);
      }
      const extras = this._extraKinds();
      setChildren(this.extrasEl, this.extraButtons.filter((b) => extras.includes(b.getAttribute("data-extra"))));
      if (extras.length) nodes.push(this.extrasEl);
      setChildren(this.lines, nodes);
      this._updateScaleBar(M, slide, camera);
      this._updateInset(slide);
    }

    // The slide's optical paths, as many as it has (a path the layout did not describe is only numbered).
    _paths() {
      const slide = this.sv.slide;
      const listed = Array.isArray(slide.opticalPaths) ? slide.opticalPaths : [];
      const count = Math.max(listed.length, (slide.base && slide.base.opticalPaths) || 1);
      return Array.from({ length: count }, (_, i) => listed[i] || { identifier: String(i + 1) });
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

    _updateInset(slide) {
      // The inset's tiles change when the viewport's cache does (an arrival, an eviction), or when the plane, path or window does.
      const win = this.sv.window;
      const key = [this.sv.cache ? this.sv.cache.size : 0, this.sv.focalPlane, this.sv.opticalPath, win ? `${win.center}/${win.width}` : ""].join("|");
      if (key !== this._insetKey) {
        this._insetKey = key;
        this.sv.drawOverview(this.insetCanvas);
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
      const token = ++this._popToken;
      const doc = this.doc;
      const node = doc.createElement("div");
      node.className = "slide-extra-pop";
      node.setAttribute("role", "dialog");
      node.setAttribute("aria-label", EXTRA_LABELS[kind]);
      node.tabIndex = -1;
      const head = doc.createElement("div");
      head.className = "slide-extra-head";
      const title = doc.createElement("span");
      title.textContent = EXTRA_LABELS[kind];
      const close = doc.createElement("button");
      close.type = "button";
      close.className = "slide-extra-close";
      close.setAttribute("aria-label", `Close the ${EXTRA_LABELS[kind].toLowerCase()}`);
      close.textContent = "×";
      close.addEventListener("click", () => this._closePop());
      head.append(title, close);
      const body = doc.createElement("div");
      body.className = "slide-extra-body";
      body.textContent = "Loading…";
      node.append(head, body);
      node.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          this._closePop();
        }
      });
      this.el.appendChild(node);
      const pop = { kind, node, token, requestId: null, url: null, image: null };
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
          if (this._pop !== pop || pop.token !== this._popToken) return;
          pop.requestId = null;
          if (!response || !(response.dataBytes instanceof Uint8Array) || !response.dataBytes.length) {
            body.textContent = `The ${EXTRA_LABELS[kind].toLowerCase()} could not be shown`;
            return;
          }
          const url = this.win.URL.createObjectURL(new this.win.Blob([response.dataBytes], { type: response.mimeType || "image/png" }));
          const image = doc.createElement("img");
          image.alt = EXTRA_LABELS[kind];
          image.src = url;
          pop.url = url;
          pop.image = image;
          body.replaceChildren(image);
        },
        (error) => {
          if (this._pop !== pop || (error && (error.code === "CANCELLED" || error.name === "AbortError"))) return;
          pop.requestId = null;
          body.textContent = `The ${EXTRA_LABELS[kind].toLowerCase()} could not be shown: ${(error && error.message) || error}`;
        }
      );
    }

    // Closing drops the rendered image (its object URL is revoked, the <img> emptied) and a request still pending.
    _closePop() {
      const pop = this._pop;
      if (!pop) return;
      this._pop = null;
      this._popToken++;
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
      this.extrasEl.removeEventListener("click", this._onExtraClick);
      this.el.removeEventListener("mousedown", this._onInteract);
      this.el.removeEventListener("pointerdown", this._onInteract);
      this.el.classList.add("hidden");
      this.magEl.textContent = "";
      this.levelEl.textContent = "";
      this.insetView.replaceChildren();
    }
  }

  return Object.freeze({ SlideHud, EXTRA_LABELS });
});
