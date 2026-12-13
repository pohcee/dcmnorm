// The viewer's name, logo, help link and notice. A classic script (the page loads it before viewer-chrome.js); Node tests
// load it through the module.exports guard below. applyBranding(doc, overrides) fills every [data-dv-brand=name|logo|help|
// home|notice] element, so an embedding page can rebrand the viewer without editing its markup.
(function (root) {
  "use strict";

  // The logo, from this script's own address (src/viewer/branding.js -> app/img/), so any page that loads it finds it.
  var script = root && root.document && root.document.currentScript;
  var LOGO = script && script.src ? new URL("../../app/img/dcmnorm-icon.png", script.src).href : "img/dcmnorm-icon.png";

  var Branding = {
    name: "dcmnorm Viewer",
    logoUrl: LOGO,
    helpUrl: "https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md",
    // Where the brand (icon, name, GitHub pill) links: the project's repository.
    homeUrl: "https://github.com/pohcee/dcmnorm",
    notice: "Not for diagnostic use",
  };

  function each(doc, kind, fn) {
    var list = doc.querySelectorAll("[data-dv-brand=" + kind + "]");
    for (var i = 0; i < list.length; i++) fn(list[i]);
  }

  // The branding last applied (the defaults until then): what the report PDF's footer names.
  var applied = null;

  // branding: a Partial<Branding>; a missing or empty field keeps the default.
  function applyBranding(doc, branding) {
    var b = {};
    var given = branding || {};
    Object.keys(Branding).forEach(function (k) { b[k] = given[k] || Branding[k]; });
    applied = b;
    each(doc, "name", function (el) { el.textContent = b.name; });
    each(doc, "notice", function (el) { el.textContent = b.notice; });
    each(doc, "logo", function (el) { el.setAttribute("src", b.logoUrl); el.setAttribute("alt", b.name); });
    each(doc, "help", function (el) { el.setAttribute("href", b.helpUrl); });
    each(doc, "home", function (el) { el.setAttribute("href", b.homeUrl); });
    if (typeof doc.title === "string") doc.title = b.name;
  }

  function current() {
    var b = {};
    Object.keys(Branding).forEach(function (k) { b[k] = (applied || Branding)[k]; });
    return b;
  }

  var api = { applyBranding: applyBranding, current: current, Branding: Branding };
  if (root) {
    root.DVBranding = api;
    // The page's markup carries the defaults already; this lets a host's overrides (window.DV_BRANDING) win.
    if (root.document) root.document.addEventListener("DOMContentLoaded", function () { applyBranding(root.document, root.DV_BRANDING); });
  }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : null);
