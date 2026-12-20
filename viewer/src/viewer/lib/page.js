// Where the viewer is on the page: DV.root, the element mount() (src/index.js) made for it, or null while there is
// none. Everything the viewer draws in the page's own window is in it, and it looks for its elements only there: the
// page may have the same ids, so without a viewer nothing is found. In a window of another screen that is the element
// its page made for this viewer (src/surface/index.js): when another viewer has the window, it has an element of its
// own there, and this one's isn't on the page any more. Any other document is the viewer's whole.
(function (DV) {
if (!("root" in DV)) DV.root = null;

const layers = new WeakMap(); // the document of another screen's window -> the viewer's element in it

// `root` is the viewer's element in `doc`, from now on and for as long as the document lives.
function setLayer(doc, root) {
  layers.set(doc, root);
}

// The element with `id`: in DV.root for the page's document (null while there is no viewer), in the viewer's element of
// another screen's, in `doc` itself for any other.
function byId(id, doc = document) {
  const root = doc === document ? DV.root : layers.get(doc);
  if (root) return root.querySelector(`[id="${id}"]`);
  return doc === document ? null : doc.getElementById(id);
}

// Where a dialog, a menu or a bar goes: DV.root, the viewer's element on another screen, or the body of another
// document. Without a viewer, an element that is not on the page.
function layerOf(doc = document) {
  return doc === document ? DV.root || doc.createElement("div") : layers.get(doc) || doc.body;
}

// What to search for elements of the viewer in `doc`: its element there, or the document.
function scopeOf(doc = document) {
  return (doc === document ? DV.root : layers.get(doc)) || doc;
}

// ---- The viewer's own px ----
// A host may draw the viewer larger or smaller than it is laid out (CSS zoom or transform: scale, of its element or of
// one around it). An event's clientX/Y and getBoundingClientRect() are then in px of the window; lengths in styles,
// offsetWidth, clientWidth and what is drawn on a canvas or an svg are in the viewer's own. Whatever compares the two,
// or puts something where the pointer is, goes through ownPoint and ownRect: both in own px from layerOf()'s corner.

// layerOf(doc)'s corner in the window, and how many px of the window one of its own is wide (x) and high (y).
function ownSpace(doc = document) {
  const layer = layerOf(doc);
  const { left, top, width, height } = layer.getBoundingClientRect();
  // offsetWidth is a whole number: a difference of less than one px is no scale.
  const ratio = (seen, own) => (seen > 0 && own > 0 && Math.abs(seen - own) >= 1 ? seen / own : 1);
  return { left, top, x: ratio(width, layer.offsetWidth), y: ratio(height, layer.offsetHeight) };
}

// Where an event, or another {clientX, clientY} of doc's window, is: {x, y}.
function ownPoint({ clientX, clientY }, doc = document) {
  const space = ownSpace(doc);
  return { x: (clientX - space.left) / space.x, y: (clientY - space.top) / space.y };
}

// The box of `el`: {left, top, right, bottom, width, height}.
function ownRect(el) {
  const space = ownSpace(el.ownerDocument);
  const rect = el.getBoundingClientRect();
  const left = (rect.left - space.left) / space.x;
  const top = (rect.top - space.top) / space.y;
  const width = rect.width / space.x;
  const height = rect.height / space.y;
  return { left, top, right: left + width, bottom: top + height, width, height };
}

// Whether the page shows the viewer turned, skewed, mirrored or in perspective: ownPoint and ownRect are wrong then.
// Seen at the corners, so whatever of the page does it counts.
function isTurned() {
  const marks = [["0", "0"], ["100%", "0"], ["0", "100%"], ["100%", "100%"]].map(([left, top]) => {
    const mark = document.createElement("i");
    Object.assign(mark.style, { position: "absolute", left, top, width: "0", height: "0" });
    return DV.root.appendChild(mark);
  });
  const [a, b, c, d] = marks.map((mark) => mark.getBoundingClientRect());
  marks.forEach((mark) => mark.remove());
  const apart = (p, q) => Math.abs(p - q) > 0.5;
  return apart(a.top, b.top) || apart(c.top, d.top) || apart(a.left, c.left) || apart(b.left, d.left)
    || b.left < a.left || c.top < a.top;
}

// What is seen of layerOf(doc) in its window, in px of the window: {left, top, right, bottom}.
function seenBox(doc = document) {
  const box = layerOf(doc).getBoundingClientRect();
  const win = doc.defaultView;
  return {
    left: Math.max(0, box.left), top: Math.max(0, box.top),
    right: Math.min(win.innerWidth, box.right), bottom: Math.min(win.innerHeight, box.bottom),
  };
}

// Puts `el`, a menu in layerOf(), at (x, y) of the window (clientX, clientY), or as near as it is seen whole. Its
// `position: fixed` counts from layerOf()'s corner (app/css/viewer.css).
function placeAt(el, x, y) {
  const { width, height } = el.getBoundingClientRect();
  const seen = seenBox(el.ownerDocument);
  const at = ownPoint({
    clientX: Math.max(seen.left, Math.min(x, seen.right - width - 4)),
    clientY: Math.max(seen.top, Math.min(y, seen.bottom - height - 4)),
  }, el.ownerDocument);
  el.style.left = `${at.x}px`;
  el.style.top = `${at.y}px`;
}

// Scrolls the viewer's own list that `el` is in, until it is seen ("nearest") or at the top ("start"). Not
// scrollIntoView, which scrolls the host's page too.
function reveal(el, { block = "nearest", behavior = "auto" } = {}) {
  const layer = layerOf(el.ownerDocument);
  let list = el.parentElement;
  while (list && list !== layer && !/auto|scroll/.test(getComputedStyle(list).overflowY)) list = list.parentElement;
  if (!list || list === layer) return;
  const rect = ownRect(el);
  const above = rect.top - ownRect(list).top - list.clientTop;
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
Object.assign(DV, {
  setLayer, byId, layerOf, scopeOf,
  ownSpace, ownPoint, ownRect, isTurned, seenBox, placeAt, reveal, eventElement, isField,
});
})((globalThis.DV = globalThis.DV || {}));
