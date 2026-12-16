// The portal's one HTML-escaping helper. Every value interpolated into an HTML string -
// DICOM tag values (PatientName, StudyDescription, ... come from modalities and PACS, so they are
// attacker controlled), config fields, user names - goes through escapeHtml, in text and in
// quoted attribute values alike. Where code only sets text, use .text() / textContent instead.
//
// escapeHtml(v): null/undefined -> "", anything else String(v) with & < > " ' ` escaped.
// escapeAttr is the same function, named for attribute contexts (always quote the attribute).
//
// Loaded as a classic script before src/viewer/lib/utils.js (globals escapeHtml, escapeAttr, DVHtml) and
// require()-able from node tests.
(function (root) {
  "use strict";
  var DV = (globalThis.DV = globalThis.DV || {});

  var ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };

  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value).replace(/[&<>"'`]/g, function (c) {
      return ENTITIES[c];
    });
  }

  var api = { escapeHtml: escapeHtml, escapeAttr: escapeHtml };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) {
    root.DVHtml = api;
    DV.escapeHtml = escapeHtml;
    DV.escapeAttr = escapeHtml;
  }
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
