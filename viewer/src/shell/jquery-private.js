// The viewer's own jQuery and Bootstrap (jquery.js, made from the vendored files), confined to the viewer's element:
// what they would look up, listen to or add in the whole page, they do under DV.root (src/viewer/lib/page.js). The
// page's own jQuery and Bootstrap are separate copies and not touched.
import { jQuery as $ } from "./jquery.js";

const DV = (globalThis.DV = globalThis.DV || {});

// $("#id") and $(".class"), the viewer's and Bootstrap's, look under DV.root and find nothing without one; "body" is
// that element.
const Init = $.fn.init;
$.fn.init = function (selector, context) {
  if (typeof selector === "string" && !context && !/^\s*</.test(selector)) {
    return selector === "body" || !DV.root ? new Init(DV.root) : new Init(selector, DV.root);
  }
  return new Init(selector, context);
};
$.fn.init.prototype = $.fn;

// jQuery tries an element out in <html> or <body> to learn these; every browser the viewer runs in answers alike.
$.support.boxSizingReliable = () => true;
for (const name of ["top", "left", "marginRight"]) delete $.cssHooks[name].get;
// show() on an element hidden by a stylesheet: what display its kind has, learnt under DV.root.
const displays = new Map();
function displayOf(tag) {
  if (!displays.has(tag)) {
    const probe = document.createElement(tag);
    (DV.root || document.body).appendChild(probe);
    const { display } = getComputedStyle(probe);
    probe.remove();
    displays.set(tag, display === "none" ? "block" : display);
  }
  return displays.get(tag);
}
const show = $.fn.show;
$.fn.show = function (...how) {
  if (how.length) return show.apply(this, how);
  return this.each((i, el) => {
    if (!el.style) return;
    if (el.style.display === "none") el.style.display = $._data(el, "olddisplay") || "";
    if (el.style.display === "" && $.css(el, "display") === "none") el.style.display = displayOf(el.nodeName);
  });
};

// A dialog's backdrop and the "modal-open" class go on DV.root. The page keeps its scrollbar, so nothing is made up for
// it. A dialog of a viewer that is closed doesn't open.
const Modal = $.fn.modal.Constructor;
const showModal = Modal.prototype.show;
Modal.prototype.show = function (related) {
  if (!DV.root || !DV.root.contains(this.$element[0])) return undefined;
  this.$body = $(DV.root);
  return showModal.call(this, related);
};
// An open dialog takes the focus back from the rest of the viewer, not from the page's own fields.
Modal.prototype.enforceFocus = function () {
  $(document)
    .off("focusin.bs.modal")
    .on("focusin.bs.modal", (event) => {
      const target = DV.eventElement(event);
      if (target && target !== document && !this.$element[0].contains(target)) this.$element.trigger("focus");
    });
};
Modal.prototype.checkScrollbar = function () {
  this.bodyIsOverflowing = false;
  this.scrollbarWidth = this.measureScrollbar();
};
// Whether a dialog is taller than what it is in: the viewer's element, not the window.
Modal.prototype.adjustDialog = function () {
  const scrolls = this.$element[0].scrollHeight > DV.root.clientHeight;
  this.$element.css({ paddingLeft: scrolls ? this.scrollbarWidth : "", paddingRight: "" });
};

// Bootstrap binds its data-toggle handlers on the document as it loads, for the whole page. They are taken off, and
// while the viewer is mounted bound for its element alone.
const dataApi = [];
for (const [type, handlers] of Object.entries($._data(document, "events") || {})) {
  for (const { namespace, selector, handler } of handlers) dataApi.push({ type, namespace, selector, handler });
}
$(document).off();
$(window).off();

/** Binds Bootstrap's handlers in DV.root. Returns what takes every jQuery listener off document and window. */
export function bindPage() {
  for (const { type, namespace, selector, handler } of dataApi) {
    const scoped =
      selector &&
      selector
        .split(",")
        .map((part) => `.dv-viewer ${part.trim()}`)
        .join(",");
    $(document).on(`${type}.${namespace}`, scoped || null, handler);
  }
  return () => {
    $(document).off();
    $(window).off();
  };
}

/**
 * Removes `element`, and forgets all that jQuery keeps about elements, removed ones too: their listeners hold the whole
 * viewer. Only the viewer uses this jQuery, and bindPage's have been taken off.
 */
export function discard(element) {
  $(element).remove();
  forget();
}

/** The same of everything in `element`, but for its children that match `kept`. */
export function empty(element, kept) {
  $(element).contents().filter(function () { return !(this.nodeType === 1 && this.matches(kept)); }).remove();
  forget();
}

function forget() {
  // As its constructor makes it: key 0 is for what can hold no data.
  for (const store of $._stores) store.cache = Object.defineProperty({}, 0, { get: () => ({}) });
}

export { $ };
