// Versioned asset URLs (#1045). The bucket serves every portal file with Cache-Control max-age=3600 at a fixed URL, so
// after a release a browser could run new scripts next to cached old ones for up to an hour. deploy.sh therefore
// stamps the release into the deployed copy of every HTML file (scripts/stamp-assets.js): `?v=<version>` on each local
// <script src> / <link href>, and the version into <meta name="sb-version" content="">. Scripts that load other
// scripts, styles or worklets at run time pass the URL through SBAssetVersion.url() so they get the same `v`.
//
// In git (and locally) the meta is empty: url() returns its input unchanged, so dev URLs stay unversioned.
//
//   version(doc)          -> the stamped release ("" when the page is not stamped)
//   url(src, doc)         -> src with v=<version> when src is same-origin and the page is stamped, else src
//   withVersion(src, ver) -> src with v=ver (kept as is when ver is empty, src already has a v= or is not local)
//   isLocalUrl(src)       -> true for relative, root-relative and (given an origin) same-origin absolute URLs
//
// Loaded as a classic script early on the pages that load assets at run time (global SBAssetVersion), and
// require()-able from node (the deploy stamping and its tests share withVersion / isLocalUrl).
(function (root) {
  "use strict";

  var SCHEME = /^[a-z][a-z0-9+.-]*:/i;

  // origin: optional; when given, an absolute http(s) URL on that origin counts as local.
  function isLocalUrl(src, origin) {
    if (typeof src !== "string") return false;
    var s = src.trim();
    if (!s || s.charAt(0) === "#") return false;
    if (s.slice(0, 2) === "//") return !!origin && sameOrigin(s, origin);
    if (SCHEME.test(s)) return !!origin && /^https?:/i.test(s) && sameOrigin(s, origin);
    return true;
  }

  function sameOrigin(s, origin) {
    try {
      return new URL(s, origin).origin === origin;
    } catch (e) {
      return false;
    }
  }

  function hasVersionParam(query) {
    return query.split("&").some(function (part) {
      return part === "v" || part.slice(0, 2) === "v=";
    });
  }

  // String surgery (not URL()) so a relative URL stays relative and its other characters are left as written.
  function withVersion(src, version, origin) {
    if (!version || !isLocalUrl(src, origin)) return src;
    var hashAt = src.indexOf("#");
    var hash = hashAt >= 0 ? src.slice(hashAt) : "";
    var rest = hashAt >= 0 ? src.slice(0, hashAt) : src;
    var qAt = rest.indexOf("?");
    var query = qAt >= 0 ? rest.slice(qAt + 1) : "";
    if (qAt >= 0 && hasVersionParam(query)) return src; // explicitly versioned (e.g. favicon.svg?v=8): leave it
    var sep = qAt < 0 ? "?" : query === "" || /&$/.test(query) ? "" : "&";
    return rest + sep + "v=" + encodeURIComponent(version) + hash;
  }

  function currentDoc(doc) {
    return doc || (typeof document !== "undefined" ? document : null);
  }

  function version(doc) {
    var d = currentDoc(doc);
    if (!d || !d.querySelector) return "";
    var meta = d.querySelector('meta[name="sb-version"]');
    var v = meta && meta.getAttribute("content");
    return v ? String(v).trim() : "";
  }

  function url(src, doc) {
    var d = currentDoc(doc);
    var origin = "";
    try {
      origin = (d && d.location && d.location.origin) || "";
    } catch (e) {
      origin = "";
    }
    if (origin === "null") origin = "";
    return withVersion(src, version(d), origin || undefined);
  }

  var api = { version: version, url: url, withVersion: withVersion, isLocalUrl: isLocalUrl };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SBAssetVersion = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
