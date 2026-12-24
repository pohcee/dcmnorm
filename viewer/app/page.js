// The viewer's own page (app/index.html): mounts the viewer in #viewer as any host does (src/index.js), with the open
// screen. DcmnormViewer on the window is mount on this page's element, and the running session's API (src/start.js),
// for a page that wants to start it itself: with data-dv-autostart="false" on <html> or <body>, or window.DV_AUTOSTART
// = false set before this script, nothing is started and DcmnormViewer.start(options) does it. window.DV_BRANDING is
// the branding when the options give none; the page's title is its name.
import { load, mount } from "../src/index.js";
// The API itself, for what is asked of it before the viewer's scripts are loaded. They bring it again: api() is the
// last.
import "../src/start.js";

const { t } = globalThis.DVI18n; // src/viewer/i18n.js, which src/index.js imports

const element = document.getElementById("viewer");
const api = () => globalThis.DV.DcmnormViewer;

// This page's own choice of language: ?lang=es-419 (or es, es-MX, ...), unless the options name one. A host's page
// chooses it through config.language; the viewer never takes the browser's.
const asked = new URLSearchParams(location.search).get("lang");

function start(options = {}) {
  const branding = options.branding || window.DV_BRANDING;
  if (branding && branding.name) document.title = branding.name;
  const config = options.config || {};
  const language = asked && config.language === undefined ? { config: { ...config, language: asked } } : {};
  return mount(element, { ...options, branding, ...language });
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
      () => false,
    ),
};
for (const name of ["can", "plugins", "sink", "identity", "missingFeatures"]) {
  window.DcmnormViewer[name] = (...args) => api()[name](...args);
}

const off = (el) => (el.getAttribute("data-dv-autostart") || "").toLowerCase() === "false";
const isOff = window.DV_AUTOSTART === false || off(document.documentElement) || off(document.body);

// Not started by itself: the scripts are loaded ahead. Those that fail are loaded by start(), which says so. A file of
// the viewer that could not be loaded: mount has said so in the element, the button is this page's. That this script
// or one of its imports doesn't load is page-load.js's.
function run() {
  if (isOff) {
    load(element).catch((error) => console.warn(error.message));
    return;
  }
  start().catch((error) => {
    if (error.code !== "DV_LOAD_FAILED") throw error;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "page-again";
    button.textContent = t("Try again");
    button.addEventListener("click", () => {
      button.disabled = true;
      run();
    });
    element.append(button);
  });
}
run();
