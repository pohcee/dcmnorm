// The installed local viewer's service worker (docs/viewer.md). A TEMPLATE: scripts/build-site.mjs
// writes dist/site/sw.js from it with BUILD (the app files' content hash) and PRECACHE (exactly the build's own
// files, relative to this script) filled in. The page registers it only when the build has set
// <meta name="dv-service-worker"> (src/viewer/open-shell.js), so this template is never registered.
//
//   install   precache every file of the build (bypassing the HTTP cache) into the cache "dv-local-viewer-<BUILD>"
//   activate  delete every other "dv-local-viewer-*" cache (older builds), take control of the open page
//   fetch     a GET of a precached URL (a navigation to the app's root or index.html is index.html): from the cache, else
//             the network. Anything else goes to the network untouched and is never stored: no study data, no other
//             origin, nothing the app did not ship.
//
// A new build waits until every window of the app is closed, so a running viewer never mixes two builds; it applies on the
// next launch with a network connection. Or at once, when a page says "dv-activate" (src/updates.js: its reader wants the
// new version, and the page is loaded again): then the older builds' files stay while other windows of the app run them.
"use strict";

const BUILD = "__DV_BUILD__";
const PRECACHE = [/* __DV_PRECACHE__ */];

const PREFIX = "dv-local-viewer-";
const CACHE = PREFIX + BUILD;
const URLS = PRECACHE.map((p) => new URL(p, self.location.href).href);
const KNOWN = new Set(URLS);
const INDEX = new URL("index.html", self.location.href).href;
const ROOT = new URL("./", self.location.href).href;

let isAsked = false; // a page asked for this build
self.addEventListener("message", (event) => {
  if (event.data !== "dv-activate") return;
  isAsked = true;
  event.waitUntil(self.skipWaiting());
});

async function othersRun() {
  if (!isAsked) return false;
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.filter((one) => one.url.startsWith(ROOT)).length > 1; // the page that asked is one
}

self.addEventListener("install", (event) => {
  if (!URLS.length) return; // the unbuilt template
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(URLS.map((url) => new Request(url, { cache: "reload" })))),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    othersRun()
      .then((isKept) => (isKept ? [] : caches.keys()))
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

// A file of an older build, for a window that still runs it: its address has that build's hash, and the server may not
// have it any more.
function olderFile(request) {
  const url = new URL(request.url);
  return request.method === "GET" && (url.origin + url.pathname).startsWith(`${ROOT}app-`) ? url.origin + url.pathname : null;
}

self.addEventListener("fetch", (event) => {
  const key = cacheKey(event.request);
  if (!key) {
    const older = olderFile(event.request);
    if (older) event.respondWith(caches.match(older).then((hit) => hit || fetch(event.request)));
    return;
  }
  event.respondWith(
    caches
      .open(CACHE)
      .then((cache) => cache.match(key))
      .then((hit) => hit || fetch(event.request)),
  );
});
