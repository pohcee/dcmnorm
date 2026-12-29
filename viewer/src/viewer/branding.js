// The viewer's name, logo, help link and notice. A classic script; Node tests load it through the module.exports guard
// below. applyBranding(root, overrides, isHosted) fills every [data-dv-brand=name|logo|help|home|notice|subtitle] element
// under `root`, the start screen's [data-dv-start=title|lead|folder|files|others|drop|footer], and shows or hides the
// [data-dv-brand=links] (the project's) and [data-dv-brand=local] ones (what is only true of files the person opens here):
// DcmnormViewer.start (src/start.js) does, with the host's `branding`. The page's title is the page's own.
(function (root) {
  "use strict";
  var DV = (globalThis.DV = globalThis.DV || {});
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  // The logo, from this script's own address (src/viewer/branding.js -> app/img/), so any page that loads it finds it.
  var script = root && root.document && root.document.currentScript;
  var LOGO = script && script.src ? new URL("../../app/img/dcmnorm-icon.png", script.src).href : "img/dcmnorm-icon.png";

  // The defaults are English, as the report PDF's footer has them; the page shows the viewer's own in the language.
  var Branding = {
    name: "dcmnorm Viewer",
    logoUrl: LOGO,
    helpUrl: "https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md",
    // Where the icon and the name lead: the project's repository.
    homeUrl: "https://github.com/pohcee/dcmnorm",
    notice: "Not for diagnostic use",
    // The line under the name and the project's version and links. Neither is there with a host that doesn't ask for it.
    subtitle: "DICOM studies from your computer, in your browser \u00b7 nothing is uploaded",
    links: true,
  };

  // Whether the options of start() have a part of a host that studies come from, or that they, or work on them, can go to.
  // Only without one is it true that nothing is uploaded. The viewer's own sinks (a folder, a download) are none of these.
  function hasHost(opts) {
    var o = opts || {};
    var any = function (value) { return !!value && Object.keys(value).some(function (k) { return !!value[k]; }); };
    return !!(o.storage || o.provider || o.source || o.sink || any(o.stores) || any(o.plugins) || any(o.extensions));
  }

  function each(root, kind, fn) {
    var list = root.querySelectorAll("[data-dv-brand=" + kind + "]");
    for (var i = 0; i < list.length; i++) fn(list[i]);
  }

  // The branding last applied (the defaults until then): what the report PDF's footer names.
  var applied = null;
  var overrides = null; // the host's `branding` it came from
  var hosted = false;

  // The texts of the start screen: one that is given replaces the markup's, "" is none. A button always says something.
  var ownTexts = new WeakMap(); // element -> the markup's text, where another replaced it
  function applyStart(root, texts, isHosted) {
    ["title", "lead", "folder", "files", "others", "drop", "footer"].forEach(function (name) {
      var el = root.querySelector("[data-dv-start=" + name + "]");
      if (!el) return;
      var text = texts[name];
      var isGiven = typeof text === "string" && (!!text || (name !== "folder" && name !== "files" && name !== "others"));
      if (!isGiven && !ownTexts.has(el)) return;
      var at = el.lastElementChild || el; // after an icon
      if (!ownTexts.has(el)) ownTexts.set(el, at.textContent);
      at.textContent = isGiven ? text : ownTexts.get(el);
      el.hidden = isGiven ? !text : isHosted && (name === "lead" || name === "footer");
    });
  }

  // branding: a Partial<Branding>; a missing or empty field keeps the default, but an empty subtitle is none, and so is a
  // helpUrl of null. isHosted: hasHost() of the session's options.
  function applyBranding(root, branding, isHosted) {
    var b = {};
    var given = branding || {};
    Object.keys(Branding).forEach(function (k) { b[k] = given[k] || Branding[k]; });
    b.links = typeof given.links === "boolean" ? given.links : !isHosted;
    // What the host gives is shown as it is, also where it is the same words as the viewer's own.
    var ownNotice = !given.notice;
    var ownSubtitle = typeof given.subtitle !== "string";
    b.subtitle = typeof given.subtitle === "string" ? given.subtitle : isHosted ? "" : Branding.subtitle;
    b.homeUrl = given.homeUrl || (b.links ? Branding.homeUrl : "");
    // config.notice goes before the branding's: "" is none.
    var notice = DV.viewerConfig ? DV.viewerConfig.notice() : undefined;
    if (notice !== undefined) { b.notice = notice; ownNotice = false; }
    applied = b;
    overrides = given;
    hosted = !!isHosted;
    var notice = ownNotice ? t("Not for diagnostic use") : b.notice;
    var subtitle = ownSubtitle && b.subtitle ? t("DICOM studies from your computer, in your browser \u00b7 nothing is uploaded") : b.subtitle;
    each(root, "name", function (el) { el.textContent = b.name; });
    each(root, "notice", function (el) { el.textContent = notice; el.hidden = !notice; });
    each(root, "logo", function (el) { el.setAttribute("src", b.logoUrl); el.setAttribute("alt", b.name); });
    each(root, "subtitle", function (el) { el.textContent = subtitle; el.hidden = !subtitle; });
    each(root, "links", function (el) { el.hidden = !b.links; });
    // The version is the markup's translate="no" (scripts/check-versions.py writes it): its title is said here.
    var version = root.querySelector && root.querySelector(".dv-brand-version");
    if (version) version.setAttribute("title", t("Viewer version"));
    each(root, "local", function (el) { el.hidden = hosted; });
    // The markup's titles name the project.
    each(root, "help", function (el) {
      el.hidden = given.helpUrl === null;
      el.setAttribute("href", b.helpUrl);
      if (b.helpUrl !== Branding.helpUrl) el.setAttribute("title", t("How this viewer works"));
    });
    each(root, "home", function (el) {
      if (b.homeUrl) el.setAttribute("href", b.homeUrl);
      else el.removeAttribute("href");
      if (b.homeUrl !== Branding.homeUrl) el.removeAttribute("title");
    });
    if (root.querySelector) applyStart(root, given.start || {}, hosted);
  }

  // The same branding again: config.notice changed.
  function refresh(root) {
    applyBranding(root, overrides, hosted);
  }

  function current() {
    var b = {};
    Object.keys(Branding).forEach(function (k) { b[k] = (applied || Branding)[k]; });
    return b;
  }

  var api = { applyBranding: applyBranding, refresh: refresh, hasHost: hasHost, current: current, Branding: Branding };
  if (root) root.DVBranding = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : null);
