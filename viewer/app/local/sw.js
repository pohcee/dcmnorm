// The installed local viewer's service worker (#1514, docs/local-viewer.md section 5). A TEMPLATE: scripts/build-local-viewer.mjs
// writes dist/local-viewer/sw.js from it with BUILD (the app files' content hash) and PRECACHE (exactly the build's own
// files, relative to this script) filled in. The page registers it only when the build has set
// <meta name="sb-service-worker"> (js/viewer/local/local-shell.js), so this template is never registered.
//
//   install   precache every file of the build (bypassing the HTTP cache) into the cache "sb-local-viewer-<BUILD>"
//   activate  delete every other "sb-local-viewer-*" cache (older builds), take control of the open page
//   fetch     a GET of a precached URL (a navigation to the app's root or index.html is index.html): from the cache, else
//             the network. Anything else goes to the network untouched and is never stored: no study data, no other
//             origin, nothing the app did not ship.
//
// No skipWaiting: a new build waits until every window of the app is closed, so a running viewer never mixes two builds;
// it applies on the next launch with a network connection.
"use strict";

const BUILD = "__SB_BUILD__";
const PRECACHE = [/* __SB_PRECACHE__ */];

const PREFIX = "sb-local-viewer-";
const CACHE = PREFIX + BUILD;
const URLS = PRECACHE.map((p) => new URL(p, self.location.href).href);
const KNOWN = new Set(URLS);
const INDEX = new URL("index.html", self.location.href).href;
const ROOT = new URL("./", self.location.href).href;

self.addEventListener("install", (event) => {
  if (!URLS.length) return; // the unbuilt template
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(URLS.map((url) => new Request(url, { cache: "reload" })))),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n.startsWith(PREFIX) && n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

// The cache key a request is served from, or null (network, not stored). The query is ignored: the build's URLs have
// none, and a launch or a bookmark may add one to the page's.
function cacheKey(request) {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  const bare = url.origin + url.pathname;
  if (request.mode === "navigate" && (bare === ROOT || bare === INDEX)) return KNOWN.has(INDEX) ? INDEX : null;
  return KNOWN.has(bare) ? bare : null;
}

self.addEventListener("fetch", (event) => {
  const key = cacheKey(event.request);
  if (!key) return;
  event.respondWith(
    caches
      .open(CACHE)
      .then((cache) => cache.match(key))
      .then((hit) => hit || fetch(event.request)),
  );
});
