// The viewer's own page (app/index.html): mounts the viewer in #viewer as any host does (src/index.js), with the open
// screen. DcmnormViewer on the window is mount on this page's element, and the running session's API (src/start.js),
// for a page that wants to start it itself: with data-dv-autostart="false" on <html> or <body>, or window.DV_AUTOSTART
// = false set before this script, nothing is started and DcmnormViewer.start(options) does it. window.DV_BRANDING is
// the branding when the options give none; the page's title is its name.
import { load, mount } from "../src/index.js";
// The API itself, for what is asked of it before the viewer's scripts are loaded. They bring it again: api() is the
// last.
import "../src/start.js";

const element = document.getElementById("viewer");
const api = () => globalThis.DV.DcmnormViewer;

function start(options = {}) {
  const branding = options.branding || window.DV_BRANDING;
  if (branding && branding.name) document.title = branding.name;
  return mount(element, { ...options, branding });
}

window.DcmnormViewer = {
  start,
  get session() {
    return api().session;
  },
  get PLUGINS() {
    return api().PLUGINS;
  },
  // The stored indexes are known to the scripts. Never rejects, as DcmnormViewer's own.
  clearFrameIndexCache: () =>
    load(element).then(
      () => api().clearFrameIndexCache(),
      () => {},
    ),
};
for (const name of ["can", "plugins", "sink", "identity", "missingFeatures"]) {
  window.DcmnormViewer[name] = (...args) => api()[name](...args);
}

const off = (el) => (el.getAttribute("data-dv-autostart") || "").toLowerCase() === "false";
if (window.DV_AUTOSTART === false || off(document.documentElement) || off(document.body)) load(element);
else start();
