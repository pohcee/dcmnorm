// The local viewer: the first script of app/index.html, before every viewer script. It says "local mode" to the
// shared code (src/viewer/lib/utils.js, src/viewer/lib/cache-manager.js, src/viewer/viewer-main.js, ...): no server, no session, memory only.
// A file of its own, not an inline script: the page's CSP has no 'unsafe-inline'.
window.DV_MODE = "local";
