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

// This page's own choice of language: ?lang=es-419 (or es, es-MX, ...), unless the options name one. A host's page
// chooses it through config.language; the viewer never takes the browser's.
const query = new URLSearchParams(location.search);
const asked = query.get("lang");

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

// The made-up studies of app/samples: offered on the start screen, and opened by ?sample=organs (plan, slide). Only on this
// page as it is: not under another name, and not as a patient disc's viewer.
const isPublic = !window.DV_BRANDING && !window.DV_DISC_CONTENT && location.protocol !== "file:";
let sample = null; // its bar and its provider, also for "Try again"

// The Imaging Data Commons (src/sources/idc), on the start screen and by ?idc=<StudyInstanceUID>[&series=<SeriesInstanceUID>][&read=<reading protocol>, played]: where this page is built with it.
const hasIdc = isPublic && !!document.querySelector('meta[name="dv-idc"][content="on"]');
const sources = () => import("../src/sources/index.js");
// This page's address with a study of it, or with none. The other words of it (?lang=) stay.
function addressOf(study, series, read) {
  const url = new URL(location.href);
  for (const [name, uid] of [["idc", study], ["series", series], ["read", read]]) {
    if (uid) url.searchParams.set(name, uid);
    else url.searchParams.delete(name);
  }
  return url.href;
}
async function openIdc({ study, series }, read) {
  const { idcStudy, playRead } = await sources();
  const { storage, studyUid, credit, showSeries } = idcStudy({ studyUid: study, series });
  await load(element); // the sink is one of its scripts'
  const session = await start({
    storage,
    studyUid,
    sink: new globalThis.DVSinks.DownloadSink({ doc: document }),
    branding: { links: true, subtitle: "Imaging Data Commons" },
    onOpen: async () => {
      if (await session.close()) location.assign(addressOf(null));
    },
  });
  session.statusSlot().append(credit);
  session.opened.then(() => (read ? playRead(session, read) : showSeries(session))).catch((error) => console.warn(error.message));
  return session;
}
// The start screen, with the studies of other servers.
async function startScreen() {
  if (!hasIdc) return start();
  const { dicomweb, gcs, idc } = await sources();
  // A study that is opened here has its address, so that it can be passed on. "Open..." leads back to the start screen, not to the study again.
  const onOpened = ({ studyUid, series, read }) => history.replaceState(history.state, "", addressOf(studyUid, series, read));
  const session = await start({
    startScreen: { sources: ["folder", "files", idc({ onOpened, reads: true }), gcs(), dicomweb(), "drop"] },
    onOpen: async () => {
      if (!new URLSearchParams(location.search).has("idc")) location.reload();
      else if (await session.close()) location.assign(addressOf(null));
    },
  });
  return session;
}
async function begin() {
  if (!isPublic) return start();
  const samples = () => import("./samples/index.js").catch((error) => {
    console.warn(`The samples could not be loaded: ${error.message}`);
    return { SAMPLES: [] };
  });
  const id = query.get("sample");
  if (hasIdc && query.has("idc")) {
    const named = (await sources()).askedOf(query);
    if (named) return openIdc(named, query.get("read"));
    console.warn("?idc= names no study");
  }
  // The start screen doesn't wait for them.
  const offered = async () => {
    const session = await startScreen();
    const { offerSamples } = await samples();
    if (offerSamples) offerSamples(element, asked);
    return session;
  };
  if (!id) return offered();
  const { SAMPLES, plainPage, sampleBar, sampleProvider, showSample } = await samples();
  if (!SAMPLES.includes(id)) return offered();
  if (!sample) {
    const bar = sampleBar(id, asked);
    try {
      sample = { provider: await sampleProvider(id), made: bar.made };
    } catch (error) {
      bar.failed(error);
      return start();
    }
  }
  const session = await start({
    provider: sample.provider,
    config: { segmentation: { shown: true } }, // they are what is to be seen
    onOpen: async () => {
      if (await session.close()) location.assign(plainPage());
    },
  });
  // What goes wrong with the study the viewer says itself.
  session.opened.then(() => showSample(session, id)).catch((error) => console.warn(error.message)).finally(sample.made);
  return session;
}

// Not started by itself: the scripts are loaded ahead. Those that fail are loaded by start(), which says so. A file of
// the viewer that could not be loaded: mount has said so in the element, the button is this page's. That this script
// or one of its imports doesn't load is page-load.js's.
function run() {
  if (isOff) {
    load(element).catch((error) => console.warn(error.message));
    return;
  }
  begin().catch((error) => {
    if (error.code !== "DV_LOAD_FAILED") throw error;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "page-again";
    button.textContent = error.tryAgain; // in the language it was mounted in
    button.addEventListener("click", () => {
      button.disabled = true;
      run();
    });
    element.append(button);
  });
}
run();
