// The viewer's name, logo, help link and notice. A classic script (the page loads it before viewer-chrome.js); Node tests
// load it through the module.exports guard below. applyBranding(doc, overrides) fills every [data-dv-brand=name|logo|help|
// notice] element, so an embedding page can rebrand the viewer without editing its markup.
(function (root) {
  "use strict";

  var Branding = {
    name: "dcmnorm Viewer",
    logoUrl: "../img/dv-logo.svg",
    helpUrl: "https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md",
    notice: "Not for diagnostic use",
  };

  function each(doc, kind, fn) {
    var list = doc.querySelectorAll("[data-dv-brand=" + kind + "]");
    for (var i = 0; i < list.length; i++) fn(list[i]);
  }

  // branding: a Partial<Branding>; a missing or empty field keeps the default.
  function applyBranding(doc, branding) {
    var b = {};
    var given = branding || {};
    Object.keys(Branding).forEach(function (k) { b[k] = given[k] || Branding[k]; });
    each(doc, "name", function (el) { el.textContent = b.name; });
    each(doc, "notice", function (el) { el.textContent = b.notice; });
    each(doc, "logo", function (el) { el.setAttribute("src", b.logoUrl); el.setAttribute("alt", b.name); });
    each(doc, "help", function (el) { el.setAttribute("href", b.helpUrl); });
    if (typeof doc.title === "string") doc.title = b.name;
  }

  var api = { applyBranding: applyBranding, Branding: Branding };
  if (root) {
    root.DVBranding = api;
    // The page's markup carries the defaults already; this lets a host's overrides (window.DV_BRANDING) win.
    if (root.document) root.document.addEventListener("DOMContentLoaded", function () { applyBranding(root.document, root.DV_BRANDING); });
  }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : null);
