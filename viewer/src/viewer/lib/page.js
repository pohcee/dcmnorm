// Where the viewer is on the page: DV.root, the element mount() (src/index.js) made for it, or null while there is none.
// Everything the viewer draws in the page's own window is in it, and it looks for its elements only there: the page may
// have the same ids, so without a viewer nothing is found. A secondary screen's document is the viewer's whole, so there
// the document itself is used.
(function (DV) {
if (!("root" in DV)) DV.root = null;

// The element with `id`: in DV.root for the page's document (null while there is no viewer), in `doc` itself for another.
function byId(id, doc = document) {
  if (doc !== document) return doc.getElementById(id);
  return DV.root ? DV.root.querySelector(`[id="${id}"]`) : null;
}

// Where a dialog, a menu or a bar goes: DV.root, or the body of a secondary screen. Without a viewer, an element that is
// not on the page.
function layerOf(doc = document) {
  return doc === document ? DV.root || doc.createElement("div") : doc.body;
}

// What other files use.
Object.assign(DV, { byId, layerOf });
})((globalThis.DV = globalThis.DV || {}));
