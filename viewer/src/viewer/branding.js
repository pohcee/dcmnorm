// The viewer's name, logo, help link and notice. A classic script; Node tests load it through the module.exports guard
// below. applyBranding(root, overrides) fills every [data-dv-brand=name|logo|help|home|notice] element under `root`:
// DcmnormViewer.start (src/start.js) does, with the host's `branding`. The page's title is the page's own.
(function (root) {
  "use strict";
  var DV = (globalThis.DV = globalThis.DV || {});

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

  function each(root, kind, fn) {
    var list = root.querySelectorAll("[data-dv-brand=" + kind + "]");
    for (var i = 0; i < list.length; i++) fn(list[i]);
  }

  // The branding last applied (the defaults until then): what the report PDF's footer names.
  var applied = null;
  var overrides = null; // the host's `branding` it came from

  // branding: a Partial<Branding>; a missing or empty field keeps the default.
  function applyBranding(root, branding) {
    var b = {};
    var given = branding || {};
    Object.keys(Branding).forEach(function (k) { b[k] = given[k] || Branding[k]; });
    // config.notice goes before the branding's: "" is none.
    var notice = DV.viewerConfig ? DV.viewerConfig.notice() : undefined;
    if (notice !== undefined) b.notice = notice;
    applied = b;
    overrides = given;
    each(root, "name", function (el) { el.textContent = b.name; });
    each(root, "notice", function (el) { el.textContent = b.notice; el.hidden = !b.notice; });
    each(root, "logo", function (el) { el.setAttribute("src", b.logoUrl); el.setAttribute("alt", b.name); });
    each(root, "help", function (el) { el.setAttribute("href", b.helpUrl); });
    each(root, "home", function (el) { el.setAttribute("href", b.homeUrl); });
  }

  // The same branding again: config.notice changed.
  function refresh(root) {
    applyBranding(root, overrides);
  }

  function current() {
    var b = {};
    Object.keys(Branding).forEach(function (k) { b[k] = (applied || Branding)[k]; });
    return b;
  }

  var api = { applyBranding: applyBranding, refresh: refresh, current: current, Branding: Branding };
  if (root) root.DVBranding = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : null);
