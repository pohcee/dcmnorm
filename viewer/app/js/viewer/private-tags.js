// Private data elements by creator (DICOM PS3.5 section 7.8.1): a creator string at (gggg,00xx) reserves the block xx, and
// the creator's elements are (gggg,xx00)-(gggg,xxFF). The viewer's own records are found through the creator, never at a
// hard-coded slot, so an object whose creator sits in another slot still reads.
//
// Classic script (global DVPrivateTags); module.exports under node for tests.
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVPrivateTags = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // The creators this viewer reads, preferred first. Objects from the product this viewer descends from carry the second.
  var CREATORS = ["DCMNORM VIEWER", "SAFEBRIDGE"]; // compat: SafeBridge
  var GROUP = 0x0099;
  // Element numbers inside the block.
  var ELEMENT_RECORDS = 0x10; // the measurement record JSON (UT)
  var ELEMENT_MARKER = 0x11; // the working-set marker JSON (UT)

  var hex = function (n, width) {
    return n.toString(16).toUpperCase().padStart(width, "0");
  };

  // The string a metadata element holds: flat readJson gives private elements as {vr, Value} (Value a string, or an array).
  function textOf(el) {
    var raw = el && typeof el === "object" && !Array.isArray(el) ? el.Value : el;
    var v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }

  // dataset[key], the key's hex digits in either case.
  function elementAt(dataset, key) {
    return dataset[key] !== undefined ? dataset[key] : dataset[key.toLowerCase()];
  }

  // The block byte (0x10-0xFF) of the first of `creators` found among the group's creator slots of `dataset` (a flat
  // metadata object keyed by 8-digit hex tags), or null.
  function findPrivateBlock(dataset, group, creators) {
    if (!dataset || typeof dataset !== "object") return null;
    for (var c = 0; c < creators.length; c += 1) {
      for (var block = 0x10; block <= 0xff; block += 1) {
        if (textOf(elementAt(dataset, hex(group, 4) + "00" + hex(block, 2))) === creators[c]) return block;
      }
    }
    return null;
  }

  // The 8-digit key of element `element` of the creator's block.
  function privateElementTag(group, block, element) {
    return hex(group, 4) + hex(block, 2) + hex(element, 2);
  }

  // The element's text under the first of our creators in `dataset`, or null.
  function privateText(dataset, element) {
    var block = findPrivateBlock(dataset, GROUP, CREATORS);
    if (block === null) return null;
    var key = privateElementTag(GROUP, block, element);
    var el = elementAt(dataset, key);
    var raw = el && typeof el === "object" && !Array.isArray(el) ? el.Value : el;
    var v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v : null;
  }

  return { CREATORS: CREATORS, GROUP: GROUP, ELEMENT_RECORDS: ELEMENT_RECORDS, ELEMENT_MARKER: ELEMENT_MARKER, findPrivateBlock: findPrivateBlock, privateElementTag: privateElementTag, privateText: privateText };
});
