// The viewer's own page (app/index.html): mounts the viewer in #viewer as any host does (src/index.js), with the open
// screen. DcmnormViewer on the window is mount on this page's element, and the running session's API (src/start.js),
// for a page that wants to start it itself: with data-dv-autostart="false" on <html> or <body>, or window.DV_AUTOSTART
// = false set before this script, nothing is started and DcmnormViewer.start(options) does it. window.DV_BRANDING is
// the branding when the options give none; the page's title is its name.
//
// The modules are imported here and not above: were one not to load, nothing on this page would run to say so.
const element = document.getElementById("viewer");
const api = () => globalThis.DV.DcmnormViewer;
const PAUSE_MS = 500;
const LIMIT_MS = 60 * 1000;

let load;
let mount;

// start.js is the API itself, for what is asked of it before the viewer's scripts are loaded. They bring it again: api()
// is the last.
const modules = () => Promise.all([import("../src/index.js"), import("../src/start.js")]);

// Once more after a pause (a change of network breaks what is on its way), and not for ever.
async function importModules() {
  const late = new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error(`the viewer's modules did not arrive in ${LIMIT_MS / 1000} s`)), LIMIT_MS);
  });
  const again = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS)).then(modules);
  [{ load, mount }] = await Promise.race([modules().catch(again), late]);
}

// Nothing of the viewer is there: what went wrong, and a button that tries again.
function sayFailed(error) {
  const text = document.createElement("p");
  text.textContent = `The viewer could not be loaded: ${error.message}. Check the connection and try again, or reload the page.`;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Try again";
  button.addEventListener("click", () => {
    button.disabled = true;
    run();
  });
  const box = document.createElement("div");
  box.className = "page-failed";
  box.setAttribute("role", "alert");
  box.append(text, button);
  element.replaceChildren(box);
}

function start(options = {}) {
  const branding = options.branding || window.DV_BRANDING;
  if (branding && branding.name) document.title = branding.name;
  return mount(element, { ...options, branding });
}

function offer() {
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
}

const off = (el) => (el.getAttribute("data-dv-autostart") || "").toLowerCase() === "false";
const isOff = () => window.DV_AUTOSTART === false || off(document.documentElement) || off(document.body);

async function run() {
  try {
    if (!mount) {
      await importModules();
      offer();
    }
    // Not started by itself: the scripts are loaded ahead. Those that fail are loaded by start(), which says so.
    if (isOff()) load(element).catch((error) => console.warn(error.message));
    else await start();
  } catch (error) {
    sayFailed(error);
  }
}
run();
