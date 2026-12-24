/*
 * DVPdfDocument - an encapsulated PDF drawn by the viewer itself with pdf.js (vendored in app/vendor/pdfjs-<version>/,
 * Apache-2.0), page by page onto canvases in the pane's own scrolling box.
 *
 * Why not the browser's PDF viewer in an iframe (what the pane used before): that viewer takes every mouse event over
 * it, so a pane showing a PDF could not be maximized or restored by a double-click, its right-click menu was
 * the browser's, and the wheel never reached the viewer. Drawn here, every event is the pane's: double-click and the
 * context menu act on the pane, the wheel and the scrollbar scroll the pages. Pages fit the pane's width, are drawn
 * only near the visible part (an IntersectionObserver on the box) and are let go again further away, so a long PDF
 * costs a few canvases, and are drawn again at the new width when the pane is resized (maximize, layout, window).
 * What the browser viewer had and this has not: its own zoom, find, text selection, print and download.
 *
 * pdf.js is an ES module; it is imported on the first PDF, from this script's own URL, so a page without PDFs never
 * loads it. Fonts go into the pane's document (ownerDocument), which matters for a pane on a secondary screen
 * (viewer-surface.html): a FontFace added to the main window's document is not usable by a canvas in another window.
 *
 * Usage: const view = new DVPdfDocument.PdfView({ container, doc, win }); await view.open(bytes); view.relayout;
 * view.close - and open again for the next PDF. Pure helpers (pageCssSize, renderScale) are exported for tests.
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

  // The CSS size of a page drawn to fit `availableWidth` (the box's inner width less the gaps).
  function pageCssSize(pageWidth, pageHeight, availableWidth) {
    var width = Math.max(1, Math.floor(availableWidth - 2 * PAGE_GAP));
    var height = Math.max(1, Math.round(width * (pageHeight / pageWidth)));
    return { width: width, height: height };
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
  }

  // Shows `bytes` (a Uint8Array holding a PDF), replacing whatever was shown. Resolves once the page frames are laid
  // out (pages draw as they come into view); rejects when the PDF can't be read. A later open() or close() makes an
  // earlier, still running open() resolve without touching the box.
  PdfView.prototype.open = function (bytes) {
    var self = this;
    this.close();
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
      self.slots = pages.map(function (page, index) {
        var natural = page.getViewport({ scale: 1 });
        var frame = self.doc.createElement("div");
        frame.className = "viewer-pdf-page";
        frame.setAttribute("aria-label", t("Page {page} of {count}", { page: index + 1, count: pages.length }));
        frame.dataset.page = String(index);
        self.container.appendChild(frame);
        var slot = { page: page, width: natural.width, height: natural.height, frame: frame, canvas: null, task: null, drawnWidth: 0, near: false };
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
      return pages.length;
    });
  };

  PdfView.prototype._sizeFrame = function (slot) {
    var size = pageCssSize(slot.width, slot.height, this.layoutWidth);
    slot.frame.style.width = size.width + "px";
    slot.frame.style.height = size.height + "px";
    slot.cssWidth = size.width;
  };

  PdfView.prototype._draw = function (slot) {
    if (!this.pdf || slot.task || (slot.canvas && slot.drawnWidth === slot.cssWidth)) return;
    var dpr = this.win.devicePixelRatio || 1;
    var viewport = slot.page.getViewport({ scale: renderScale(slot.width, slot.height, slot.cssWidth, dpr) });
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

  // The box changed size (pane resized, maximized, restored): lay the pages out at the new width, keep the reading
  // position (the same fraction of the document stays at the top), and draw again what is near the view.
  PdfView.prototype.relayout = function () {
    if (!this.pdf || !this.slots.length) return;
    var width = this.container.clientWidth;
    if (!width || width === this.layoutWidth) return;
    var scrollHeight = this.container.scrollHeight;
    var fraction = scrollHeight > 0 ? this.container.scrollTop / scrollHeight : 0;
    this.layoutWidth = width;
    var self = this;
    this.slots.forEach(function (slot) { self._sizeFrame(slot); });
    this.container.scrollTop = fraction * this.container.scrollHeight;
    this.slots.forEach(function (slot) {
      if (!slot.near) return;
      if (slot.task) {
        slot.task.cancel();
        slot.task = null;
      }
      self._draw(slot);
    });
  };

  PdfView.prototype.pageCount = function () {
    return this.slots.length;
  };

  // Lets go of the document, its pages and canvases, and empties the box.
  PdfView.prototype.close = function () {
    this.generation += 1;
    var self = this;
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
    this.layoutWidth = 0;
    if (this.container) {
      this.container.textContent = "";
      this.container.scrollTop = 0;
    }
  };

  var api = {
    PdfView: PdfView,
    pageCssSize: pageCssSize,
    renderScale: renderScale,
    PAGE_GAP: PAGE_GAP,
    MAX_CANVAS_PIXELS: MAX_CANVAS_PIXELS,
    PDFJS_VERSION: PDFJS_VERSION,
  };
  root.DVPdfDocument = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
