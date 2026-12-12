// The local viewer (#1513): the first script of local/index.html, before every viewer script. It says "local mode" to the
// shared code (js/utils.js, js/cache-manager.js, js/viewer/viewer-main.js, ...): no server, no session, memory only.
// A file of its own, not an inline script: the page's CSP has no 'unsafe-inline'.
window.SB_MODE = "local";
