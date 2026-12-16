// Where the viewer is on the page: DV.root, the element mount() (src/index.js) made for it, or null while there is
// none. Everything the viewer draws in the page's own window is in it, and it looks for its elements only there: the
// page may have the same ids, so without a viewer nothing is found. A secondary screen's document is the viewer's
// whole, so there the document itself is used.
(function (DV) {
if (!("root" in DV)) DV.root = null;

// The element with `id`: in DV.root for the page's document (null while there is no viewer), in `doc` itself for
// another.
function byId(id, doc = document) {
  if (doc !== document) return doc.getElementById(id);
  return DV.root ? DV.root.querySelector(`[id="${id}"]`) : null;
}

// Where a dialog, a menu or a bar goes: DV.root, or the body of a secondary screen. Without a viewer, an element that
// is not on the page.
function layerOf(doc = document) {
  return doc === document ? DV.root || doc.createElement("div") : doc.body;
}

// What is seen of layerOf(doc) in its window: {left, top, right, bottom}.
function seenBox(doc = document) {
  const box = layerOf(doc).getBoundingClientRect();
  const win = doc.defaultView;
  return {
    left: Math.max(0, box.left), top: Math.max(0, box.top),
    right: Math.min(win.innerWidth, box.right), bottom: Math.min(win.innerHeight, box.bottom),
  };
}

// Puts `el`, a menu in layerOf(), at (x, y) of the window, or as near as it is seen whole. Its `position: fixed` counts
// from layerOf()'s corner (app/css/viewer.css).
function placeAt(el, x, y) {
  const { width, height } = el.getBoundingClientRect();
  const seen = seenBox(el.ownerDocument);
  const origin = layerOf(el.ownerDocument).getBoundingClientRect();
  el.style.left = `${Math.max(seen.left, Math.min(x, seen.right - width - 4)) - origin.left}px`;
  el.style.top = `${Math.max(seen.top, Math.min(y, seen.bottom - height - 4)) - origin.top}px`;
}

// Scrolls the viewer's own list that `el` is in, until it is seen ("nearest") or at the top ("start"). Not
// scrollIntoView, which scrolls the host's page too.
function reveal(el, { block = "nearest", behavior = "auto" } = {}) {
  const layer = layerOf(el.ownerDocument);
  let list = el.parentElement;
  while (list && list !== layer && !/auto|scroll/.test(getComputedStyle(list).overflowY)) list = list.parentElement;
  if (!list || list === layer) return;
  const rect = el.getBoundingClientRect();
  const above = rect.top - list.getBoundingClientRect().top - list.clientTop;
  const below = above + rect.height - list.clientHeight;
  const top = block === "start" || above < 0 ? above : Math.max(0, Math.min(above, below));
  if (top) list.scrollBy({ top, behavior });
}

// The element a key or a drop on the document is meant for, or null when it is the page's own: one outside DV.root.
// Where nothing has the focus a key goes to the page's body, and is the viewer's. composedPath(): at the document, an
// event from inside a web component of the page has that component as its target, not the field in it.
function eventElement(event) {
  const path = event.originalEvent || event;
  const list = typeof path.composedPath === "function" ? path.composedPath() : [];
  const el = list.length ? list[0] : path.target || null;
  const doc = el && (el.ownerDocument || el);
  if (!el || doc !== document || el === doc || el === doc.body || el === doc.documentElement) return el;
  return DV.root && (list.length ? list.includes(DV.root) : DV.root.contains(el)) ? el : null;
}

// Whether `el` takes typed text.
function isField(el) {
  return !!el && (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || !!el.isContentEditable);
}

// What other files use.
Object.assign(DV, { byId, layerOf, seenBox, placeAt, reveal, eventElement, isField });
})((globalThis.DV = globalThis.DV || {}));
