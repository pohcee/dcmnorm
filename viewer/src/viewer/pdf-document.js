/*
 * DVPdfDocument - an encapsulated PDF drawn by the viewer itself with pdf.js (vendored in app/vendor/pdfjs-<version>/,
 * Apache-2.0), page by page onto canvases in the pane's own scrolling box.
 *
 * Why not the browser's PDF viewer in an iframe (what the pane used before): that viewer takes every mouse event over
 * it, so a pane showing a PDF could not be maximized or restored by a double-click, its right-click menu was
 * the browser's, and the wheel never reached the viewer. Drawn here, every event is the pane's: double-click and the
 * context menu act on the pane, the wheel and the scrollbar scroll the pages. Pages are drawn only near the visible part
 * (an IntersectionObserver on the box) and are let go again further away, so a long PDF costs a few canvases, and are
 * drawn again at the new size when it is zoomed or the pane is resized (maximize, layout, window).
 * What the browser viewer had and this has not: find, text selection, print and download.
 *
 * The size of a page is told as a zoom: 1 is its real size, a point of the PDF 1/72 inch and a CSS pixel 1/96. The view
 * keeps how it was asked for, so that a resized pane fits again:
 *   "auto"   as it opens: the box's width, but no more than AUTO_MAX_ZOOM, so that a small scan isn't blown up
 *   "width"  the box's width, however large that makes the page
 *   "page"   the whole page in the box
 *   a number that zoom, for every page
 * In the first three each page is fitted by itself: a card between two letters doesn't take the letters' zoom.
 * Ctrl or Cmd + wheel (a touchpad's pinch is that too) and two fingers zoom about where they are.
 *
 * pdf.js is an ES module; it is imported on the first PDF, from this script's own URL, so a page without PDFs never
 * loads it. Fonts go into the pane's document (ownerDocument), which matters for a pane on a secondary screen
 * (viewer-surface.html): a FontFace added to the main window's document is not usable by a canvas in another window.
 *
 * Usage: const view = new DVPdfDocument.PdfView({ container, doc, win }); await view.open(bytes); view.relayout;
 * view.close - and open again for the next PDF. view.zoom (of the page in the middle), .bounds, .setZoom(how, at),
 * .zoomBy(factor, at), .panBy(dx, dy); `at` is a point of the window that stays where it is. view.pageIndex, .goToPage(index);
 * view.rotation, .setRotation(degrees), of every page and beside its own. Options: wheelZooms() -> whether the plain wheel zooms
 * too, onZoom() after the zoom changed, onPage() after another page is the one that is read. Pure helpers (pageZoom, pageCssSize, renderScale,
 * wheelFactor) are exported for tests.
 */
(function (root) {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  var PDFJS_VERSION = "5.7.284";
  // Gap around and between pages, in CSS pixels.
  var PAGE_GAP = 8;
  // Pages within this distance of the visible part are drawn (and kept); further ones are released.
  var KEEP_MARGIN = "150% 0px";
  // Upper bound on a page canvas's backing store (width x height), so a huge page on a high-DPI screen stays sane.
  var MAX_CANVAS_PIXELS = 16 * 1024 * 1024;
  // CSS pixels in a point of the PDF, at real size.
  var PX_PER_POINT = 96 / 72;
  // How large a PDF opens at most, and what the reader can zoom to (below MIN_ZOOM as far as the whole page needs).
  var AUTO_MAX_ZOOM = 1.25;
  var MIN_ZOOM = 0.25;
  var MAX_ZOOM = 5;
  // Pages are drawn again once a zoom has stood still this long; until then their last drawing is stretched.
  var REDRAW_MS = 80;

  var currentScript = typeof document !== "undefined" && document.currentScript;
  var BASE_URL = currentScript && currentScript.src
    ? new URL("../../app/vendor/pdfjs-" + PDFJS_VERSION + "/", currentScript.src).href
    : null;

  var libraryPromise = null;
  // A page opened from disk can't import an ES module: the build for it sets root.DV_PDFJS_LOADER (src/classic/load.js),
  // which loads its classic-script copy of pdf.js with the worker in a blob worker, and resolves with the library. pdf.js
  // then has no URL for its standard fonts, wasm or ICC profiles: that loader gives it the fonts and the wasm itself, and
  // a colour with an ICC profile is drawn as the device's.
  // Where pdf.js finds its own files: none with that loader.
  function assetBase() {
    return typeof root.DV_PDFJS_LOADER === "function" ? null : BASE_URL;
  }

  // pdf.js names itself on the window as it loads: what the page had under these names (or nothing) is put back.
  function importQuietly(url) {
    var names = ["pdfjsLib", "_pdfjsTestingUtils"];
    var before = names.map(function (name) { return Object.getOwnPropertyDescriptor(root, name); });
    return import(url).then(function (lib) {
      names.forEach(function (name, i) {
        delete root[name];
        if (before[i]) Object.defineProperty(root, name, before[i]);
      });
      return lib;
    });
  }

  // The document pdf.js makes its elements with; what it adds to the body (an SVG filter, for a page with a transfer
  // function) goes into the PDF's own box.
  function documentFor(doc, box) {
    return new Proxy(doc, {
      get: function (target, key) {
        if (key === "body") return box;
        var value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  function loadLibrary() {
    var loader = typeof root.DV_PDFJS_LOADER === "function" ? root.DV_PDFJS_LOADER : null;
    if (!loader && !BASE_URL) return Promise.reject(new Error("pdf.js location unknown"));
    if (!libraryPromise) {
      libraryPromise = (loader ? Promise.resolve().then(loader) : importQuietly(BASE_URL + "pdf.min.js").then(function (lib) {
        lib.GlobalWorkerOptions.workerSrc = BASE_URL + "pdf.worker.min.js";
        return lib;
      })).catch(function (error) {
        libraryPromise = null; // a failed load (offline) is tried again on the next PDF
        throw error;
      });
    }
    return libraryPromise;
  }

  // The zoom of a page of `width` x `height` points in a box of `boxWidth` x `boxHeight` CSS pixels, for a view asked for as
  // `how` ("auto", "width", "page" or a number).
  function pageZoom(how, width, height, boxWidth, boxHeight) {
    if (typeof how === "number") return how;
    var fitWidth = Math.max(1, boxWidth - 2 * PAGE_GAP) / (width * PX_PER_POINT);
    if (how === "width") return fitWidth;
    if (how === "page") return Math.min(fitWidth, Math.max(1, boxHeight - 2 * PAGE_GAP) / (height * PX_PER_POINT));
    return Math.min(fitWidth, AUTO_MAX_ZOOM);
  }

  // The CSS size of a page of `width` x `height` points at `zoom`.
  function pageCssSize(width, height, zoom) {
    var cssWidth = Math.max(1, Math.floor(width * PX_PER_POINT * zoom + 1e-6));
    return { width: cssWidth, height: Math.max(1, Math.round(cssWidth * (height / width))) };
  }

  // What a wheel event multiplies the zoom by: a notch about a fifth, a touchpad's small steps little by little.
  function wheelFactor(event) {
    var delta = event.deltaMode ? event.deltaY * 20 : event.deltaY; // lines or pages, not pixels
    return Math.exp(-Math.max(-20, Math.min(20, delta)) * 0.01);
  }

  // The pdf.js scale that draws a page of natural width `pageWidth` at `cssWidth` on a `dpr` screen, capped so the
  // canvas holds at most MAX_CANVAS_PIXELS.
  function renderScale(pageWidth, pageHeight, cssWidth, dpr) {
    var scale = (cssWidth / pageWidth) * (dpr > 0 ? dpr : 1);
    var pixels = pageWidth * scale * pageHeight * scale;
    if (pixels > MAX_CANVAS_PIXELS) scale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
    return scale;
  }

  function PdfView(options) {
    this.container = options.container;
    this.doc = options.doc || this.container.ownerDocument;
    this.win = options.win || this.doc.defaultView;
    this.pdf = null;
    this.loadingTask = null;
    this.slots = [];
    this.observer = null;
    this.generation = 0;
    this.layoutWidth = 0;
    this.layoutHeight = 0;
    this.how = "auto";
    this.rotation = 0;
    this.wentTo = null; // {index, top}: the page gone to and where the box was then, until it is scrolled
    this.shownPage = -1; // the page onPage() was last called for
    this.redrawTimer = null;
    this.onPage = options.onPage || null;
    this.wheelZooms = options.wheelZooms || null;
    this.onZoom = options.onZoom || null;
    this.toldZoom = null; // the zoom at the last onZoom()
    this._listen();
  }

  // Shows `bytes` (a Uint8Array holding a PDF), replacing whatever was shown. Resolves once the page frames are laid
  // out (pages draw as they come into view); rejects when the PDF can't be read. A later open() or close() makes an
  // earlier, still running open() resolve without touching the box.
  PdfView.prototype.open = function (bytes) {
    var self = this;
    this.close();
    this.how = "auto";
    this.rotation = 0;
    var generation = this.generation;
    return loadLibrary().then(function (lib) {
      if (generation !== self.generation) return null;
      // pdf.js may transfer the buffer to its worker: give it a copy, the caller (OPFS cache, study store) keeps its own.
      self.loadingTask = lib.getDocument({
        data: bytes.slice(),
        ownerDocument: documentFor(self.doc, self.container),
        standardFontDataUrl: assetBase() ? assetBase() + "standard_fonts/" : undefined,
        wasmUrl: assetBase() ? assetBase() + "wasm/" : undefined,
        iccUrl: assetBase() ? assetBase() + "iccs/" : undefined,
        enableXfa: false,
      });
      self.loadingTask.onPassword = function () {
        if (self.loadingTask) self.loadingTask.destroy();
      };
      return self.loadingTask.promise;
    }).then(function (pdf) {
      if (!pdf) return null;
      if (generation !== self.generation) {
        pdf.destroy();
        return null;
      }
      self.pdf = pdf;
      return self._layoutPages(generation);
    });
  };

  PdfView.prototype._layoutPages = function (generation) {
    var self = this;
    var pdf = this.pdf;
    var pagePromises = [];
    for (var n = 1; n <= pdf.numPages; n++) pagePromises.push(pdf.getPage(n));
    return Promise.all(pagePromises).then(function (pages) {
      if (generation !== self.generation) return null;
      self.container.textContent = "";
      self.layoutWidth = self.container.clientWidth;
      self.layoutHeight = self.container.clientHeight;
      self.slots = pages.map(function (page, index) {
        var frame = self.doc.createElement("div");
        frame.className = "viewer-pdf-page";
        frame.setAttribute("aria-label", t("Page {page} of {count}", { page: index + 1, count: pages.length }));
        frame.dataset.page = String(index);
        self.container.appendChild(frame);
        var slot = { page: page, width: 0, height: 0, frame: frame, canvas: null, task: null, drawnWidth: 0, near: false };
        self._measure(slot);
        self._sizeFrame(slot);
        return slot;
      });
      self.observer = new self.win.IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          var slot = self.slots[Number(entry.target.dataset.page)];
          if (!slot) return;
          slot.near = entry.isIntersecting;
          if (slot.near) self._draw(slot);
          else self._release(slot);
        });
      }, { root: self.container, rootMargin: KEEP_MARGIN });
      self.slots.forEach(function (slot) { self.observer.observe(slot.frame); });
      self._pageMayHaveChanged();
      self._zoomChanged();
      return pages.length;
    });
  };

  // How a page is drawn at `scale`: turned as it says itself, and as the reader turned them all.
  PdfView.prototype._viewport = function (slot, scale) {
    return slot.page.getViewport({ scale: scale, rotation: (slot.page.rotate + this.rotation) % 360 });
  };

  PdfView.prototype._measure = function (slot) {
    var natural = this._viewport(slot, 1);
    slot.width = natural.width;
    slot.height = natural.height;
  };

  PdfView.prototype._sizeFrame = function (slot) {
    slot.zoom = pageZoom(this.how, slot.width, slot.height, this.layoutWidth, this.layoutHeight);
    var size = pageCssSize(slot.width, slot.height, slot.zoom);
    slot.frame.style.width = size.width + "px";
    slot.frame.style.height = size.height + "px";
    slot.cssWidth = size.width;
  };

  PdfView.prototype._draw = function (slot) {
    if (!this.pdf || slot.task || (slot.canvas && slot.drawnWidth === slot.cssWidth)) return;
    var dpr = this.win.devicePixelRatio || 1;
    var viewport = this._viewport(slot, renderScale(slot.width, slot.height, slot.cssWidth, dpr));
    var canvas = this.doc.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    var self = this;
    var drawnWidth = slot.cssWidth;
    var task = slot.page.render({ canvas: canvas, viewport: viewport });
    slot.task = task;
    task.promise.then(function () {
      // A task cancelled after it finished (relayout) or replaced by a newer one is not this slot's any more.
      if (slot.task !== task) return;
      slot.task = null;
      if (!slot.near || !self.pdf) return;
      // Swap in only once drawn: the previous drawing (another width) stays up until then, no white flash.
      if (slot.canvas) slot.canvas.remove();
      slot.canvas = canvas;
      slot.drawnWidth = drawnWidth;
      slot.frame.appendChild(canvas);
      if (drawnWidth !== slot.cssWidth) self._draw(slot); // resized while drawing
    }, function () {
      // Cancelled (scrolled away, resized, closed) or a broken page: the frame stays blank.
      if (slot.task === task) slot.task = null;
    });
  };

  PdfView.prototype._release = function (slot) {
    if (slot.task) {
      slot.task.cancel();
      slot.task = null;
    }
    if (slot.canvas) {
      slot.canvas.width = 0; // frees the backing store now, not at garbage collection
      slot.canvas.remove();
      slot.canvas = null;
      slot.drawnWidth = 0;
    }
  };

  // The box changed size (pane resized, maximized, restored): fitted pages are fitted again, what was at the top stays
  // there, and what is near the view is drawn again.
  PdfView.prototype.relayout = function () {
    if (!this.pdf || !this.slots.length) return;
    var width = this.container.clientWidth;
    var height = this.container.clientHeight;
    if (!width || (width === this.layoutWidth && height === this.layoutHeight)) return;
    var top = { x: this.layoutWidth / 2, y: 0 };
    this.layoutWidth = width;
    this.layoutHeight = height;
    this._resize(top, { x: width / 2, y: 0 });
    this._redraw();
  };

  // Gives every page the size of its zoom now. What was at `from` (CSS pixels from the box's top left corner) is at `to` then.
  PdfView.prototype._resize = function (from, to) {
    var self = this;
    var slot = this._slotAt(from.y);
    var before = this._frameBox(slot);
    var fx = (this.container.scrollLeft + from.x - before.left) / before.width;
    var fy = (this.container.scrollTop + from.y - before.top) / before.height;
    // Beside or between pages: the page's edge, for the gaps don't grow.
    fx = Math.max(0, Math.min(1, fx));
    var gap = fy < 0 ? fy * before.height : fy > 1 ? (fy - 1) * before.height : 0;
    fy = Math.max(0, Math.min(1, fy));
    this.slots.forEach(function (one) { self._sizeFrame(one); });
    var after = this._frameBox(slot);
    this.container.scrollLeft = after.left + fx * after.width - to.x;
    this.container.scrollTop = after.top + fy * after.height + gap - to.y;
    this._zoomChanged();
    this._pageMayHaveChanged(); // the middle moved, perhaps without a scroll
  };

  // Where a page's frame is in what the box scrolls.
  PdfView.prototype._frameBox = function (slot) {
    var frame = slot.frame;
    var inBox = frame.offsetParent === this.container;
    return {
      left: frame.offsetLeft - (inBox ? 0 : this.container.offsetLeft),
      top: frame.offsetTop - (inBox ? 0 : this.container.offsetTop),
      width: frame.offsetWidth || 1,
      height: frame.offsetHeight || 1,
    };
  };

  // The page at `y` CSS pixels under the box's top, or the next one under it.
  PdfView.prototype._slotAt = function (y) {
    var at = this.container.scrollTop + y;
    for (var i = 0; i < this.slots.length; i++) {
      var box = this._frameBox(this.slots[i]);
      if (box.top + box.height >= at) return this.slots[i];
    }
    return this.slots[this.slots.length - 1];
  };

  // A point of the window ({clientX, clientY}) in CSS pixels from the box's top left corner; null on its scrollbars. The page
  // may draw the box larger or smaller than its own pixels.
  PdfView.prototype.pointIn = function (at) {
    var rect = this.container.getBoundingClientRect();
    var ratio = rect.width / (this.container.offsetWidth || rect.width) || 1;
    var x = (at.clientX - rect.left) / ratio;
    var y = (at.clientY - rect.top) / ratio;
    return x < 0 || y < 0 || x >= this.container.clientWidth || y >= this.container.clientHeight ? null : { x: x, y: y };
  };

  // Draws what is near the view again at its size now, at once or, while a gesture goes on, when it stands still.
  PdfView.prototype._redraw = function (delay) {
    var self = this;
    this.win.clearTimeout(this.redrawTimer);
    if (delay) {
      this.redrawTimer = this.win.setTimeout(function () { self._redraw(); }, delay);
      return;
    }
    this.slots.forEach(function (slot) {
      if (!slot.near || slot.drawnWidth === slot.cssWidth) return;
      if (slot.task) {
        slot.task.cancel();
        slot.task = null;
      }
      self._draw(slot);
    });
  };

  // ---- Zoom ----

  // The zoom of the page in the middle of the box, 1 its real size; null without pages.
  Object.defineProperty(PdfView.prototype, "zoom", {
    get: function () { return this.slots.length ? this._slotAt(this.layoutHeight / 2).zoom : null; },
  });

  Object.defineProperty(PdfView.prototype, "bounds", {
    get: function () { return this._boundsOf(this.slots.length ? this._slotAt(this.layoutHeight / 2) : null); },
  });

  PdfView.prototype._boundsOf = function (slot) {
    var whole = slot ? pageZoom("page", slot.width, slot.height, this.layoutWidth, this.layoutHeight) : MIN_ZOOM;
    return { min: Math.min(MIN_ZOOM, whole), max: MAX_ZOOM };
  };

  PdfView.prototype._zoomChanged = function () {
    this.toldZoom = this.zoom;
    if (this.onZoom) this.onZoom();
  };

  // `how`: "auto", "width", "page" or a zoom. at: {clientX, clientY}, the point that stays where it is, else the middle; a
  // page that is fitted whole is put in view whole.
  PdfView.prototype.setZoom = function (how, at, delay) {
    if (!this.slots.length) return;
    var point = (at && this.pointIn(at)) || { x: this.layoutWidth / 2, y: this.layoutHeight / 2 };
    var slot = this._slotAt(point.y);
    var bounds = this._boundsOf(slot);
    this.how = typeof how === "number" ? Math.max(bounds.min, Math.min(bounds.max, how)) : how;
    var read = at ? this.slots.indexOf(slot) : this.pageIndex;
    this._resize(point, point);
    if (how === "page") {
      var box = this._frameBox(this.slots[read]);
      this.container.scrollTop = box.top - Math.max(PAGE_GAP, (this.layoutHeight - box.height) / 2);
      this.wentTo = { index: read, top: this.container.scrollTop };
      this._pageMayHaveChanged();
    }
    this._redraw(delay);
  };

  // The page under `at` gets `factor` times its zoom, and the others the same zoom.
  PdfView.prototype.zoomBy = function (factor, at) {
    if (!this.slots.length || !(factor > 0) || factor === 1) return;
    var point = (at && this.pointIn(at)) || { y: this.layoutHeight / 2 };
    this.setZoom(this._slotAt(point.y).zoom * factor, at, REDRAW_MS);
  };

  // The pages move with the pointer: right and down.
  PdfView.prototype.panBy = function (dx, dy) {
    this.container.scrollLeft -= dx;
    this.container.scrollTop -= dy;
  };

  // ---- Pages ----

  // The page that is read: the one gone to, until the box is scrolled, then the one in the middle. -1 without pages.
  Object.defineProperty(PdfView.prototype, "pageIndex", {
    get: function () {
      if (!this.slots.length) return -1;
      if (this.wentTo && this.wentTo.top === this.container.scrollTop) return this.wentTo.index;
      return this.slots.indexOf(this._slotAt(this.layoutHeight / 2));
    },
  });

  // Puts the page at the top of the box. -> whether there is such a page.
  PdfView.prototype.goToPage = function (index) {
    var slot = this.slots[index];
    if (!slot) return false;
    this.container.scrollTop = this._frameBox(slot).top - PAGE_GAP;
    this.wentTo = { index: index, top: this.container.scrollTop };
    this._pageMayHaveChanged();
    return true;
  };

  PdfView.prototype._pageMayHaveChanged = function () {
    var index = this.pageIndex;
    if (index === this.shownPage) return;
    this.shownPage = index;
    if (this.onPage) this.onPage();
  };

  // Turns every page to `degrees` clockwise from how the PDF has it, a multiple of 90. The page that is read stays.
  PdfView.prototype.setRotation = function (degrees) {
    var self = this;
    var rotation = ((degrees % 360) + 360) % 360;
    if (!this.slots.length || rotation === this.rotation) return;
    var index = this.pageIndex;
    this.rotation = rotation;
    this.slots.forEach(function (slot) {
      self._release(slot); // the drawing is turned the other way
      self._measure(slot);
      self._sizeFrame(slot);
    });
    this.goToPage(index);
    this._zoomChanged();
    this._redraw();
  };

  PdfView.prototype._listen = function () {
    var self = this;
    var fingers = null; // the last {clientX, clientY, distance} of two fingers
    var pair = function (event) {
      var a = event.touches[0];
      var b = event.touches[1];
      return {
        clientX: (a.clientX + b.clientX) / 2,
        clientY: (a.clientY + b.clientY) / 2,
        distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
      };
    };
    var on = function (type, listener) { self.container.addEventListener(type, listener, { passive: false }); };
    on("wheel", function (event) {
      if (!self.slots.length || !(event.ctrlKey || event.metaKey || (self.wheelZooms && self.wheelZooms()))) return;
      event.preventDefault(); // the browser would zoom its page
      if (event.deltaY) self.zoomBy(wheelFactor(event), event);
    });
    on("touchstart", function (event) {
      fingers = self.slots.length && event.touches.length === 2 ? pair(event) : null;
      if (fingers && event.cancelable) event.preventDefault();
    });
    on("touchmove", function (event) {
      if (!fingers || event.touches.length !== 2) return;
      if (event.cancelable) event.preventDefault();
      var now = pair(event);
      var from = self.pointIn(fingers);
      var to = self.pointIn(now);
      // Zoom first: a page as wide as the box has nowhere to go sideways before it is larger.
      self.zoomBy(now.distance / fingers.distance, fingers);
      if (from && to) self.panBy(to.x - from.x, to.y - from.y);
      fingers = now;
    });
    // Fitted pages of other sizes have other zooms: the one in the middle is the one that is told.
    on("scroll", function () { if (self.slots.length && self.zoom !== self.toldZoom) self._zoomChanged(); });
    on("scroll", function () { self._pageMayHaveChanged(); });
    var end = function () { fingers = null; };
    on("touchend", end);
    on("touchcancel", end);
  };

  PdfView.prototype.pageCount = function () {
    return this.slots.length;
  };

  // Lets go of the document, its pages and canvases, and empties the box.
  PdfView.prototype.close = function () {
    this.generation += 1;
    var self = this;
    this.win.clearTimeout(this.redrawTimer);
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    this.slots.forEach(function (slot) { self._release(slot); });
    this.slots = [];
    if (this.loadingTask) {
      this.loadingTask.destroy();
      this.loadingTask = null;
    }
    this.pdf = null;
    this.wentTo = null;
    this.shownPage = -1;
    this.layoutWidth = 0;
    this.layoutHeight = 0;
    if (this.container) {
      this.container.textContent = "";
      this.container.scrollTop = 0;
      this.container.scrollLeft = 0;
    }
  };

  var api = {
    PdfView: PdfView,
    pageZoom: pageZoom,
    pageCssSize: pageCssSize,
    renderScale: renderScale,
    wheelFactor: wheelFactor,
    AUTO_MAX_ZOOM: AUTO_MAX_ZOOM,
    PAGE_GAP: PAGE_GAP,
    MAX_CANVAS_PIXELS: MAX_CANVAS_PIXELS,
    PDFJS_VERSION: PDFJS_VERSION,
  };
  root.DVPdfDocument = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
