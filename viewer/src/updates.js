// Whether the site has a newer version of the viewer than the one that runs here, the notice about it, and the reload that
// gets it (docs/viewer.md "Newer versions"). mount() (src/index.js) makes one for its session.
//
// The version there is: options.updates.latest(), else version.json, which is beside the viewer's files and is read past
// every cache. { version, files }: `files`, of a build, are the viewer's own, relative to it. Never another site: which
// version is served is the host's choice.
//
// The reload: first what can fail while the study stays open, then the reader is asked about work that would be lost
// (leave(), as session.close()), then the files are fetched past the browser's cache, which has them by address (page,
// scripts, workers and wasm each by itself), and the page is loaded again. Only the reader or the host starts one, so a
// version that doesn't come can't make the page load again and again.
import "./viewer/i18n.js";
import { VERSION } from "./version.js";

export { VERSION };
const { t } = globalThis.DVI18n;

const FIRST_MS = 5 * 1000; // after the start, which has the network to itself
const EVERY_MS = 60 * 60 * 1000;
const LIMIT_MS = 10 * 1000; // of a small file, and of a worker's turn
const FILE_MS = 60 * 1000;
const INSTALL_MS = 5 * 60 * 1000;
const AT_ONCE = 8;
const SETTING = "dv-viewer-updates"; // SETTINGS.updates (src/config/settings.js)
const TRIED = "dv-viewer-reloaded-for"; // sessionStorage: the version the page was loaded again for
const HERE = import.meta.url;

const parts = (version) => {
  const found = /^v?(\d+)\.(\d+)\.(\d+)(?![\d.])/.exec(typeof version === "string" ? version.trim() : "");
  return found && found.slice(1).map(Number);
};
/** Whether version `a` is newer than `b`; false when one of them is none. */
export function isNewer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

/** What is wrong with options.updates, or "". */
export function problemOf(updates) {
  if (updates === undefined) return "";
  if (updates === null || typeof updates !== "object") return "updates is { latest, reload }";
  for (const name of ["latest", "reload"]) if (updates[name] !== undefined && typeof updates[name] !== "function") return `updates.${name} is a function`;
  return "";
}

const within = (promise, ms) => {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

// The built page's service worker (app/sw.js): its version.json is beside it, not in the folder of one build.
function workerAddress() {
  const meta = document.querySelector('meta[name="dv-service-worker"]');
  return meta && meta.content ? new URL(meta.content, document.baseURI).href : null;
}
function manifestAddress() {
  const worker = workerAddress();
  const own = /^(.*\/)src\/updates\.js$/.exec(HERE.replace(/[?#].*$/, "")); // null: a bundler moved this module
  const url = worker ? new URL("version.json", worker).href : own && `${own[1]}version.json`;
  return url && /^https?:/.test(url) ? url : null;
}

async function readManifest(url) {
  const answer = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(LIMIT_MS) });
  if (!answer.ok) throw Object.assign(new Error(`version.json: ${answer.status}`), { isMissing: answer.status === 404 });
  const { version, files } = await answer.json();
  if (!parts(version)) throw new Error("version.json has no version");
  return { version, files: Array.isArray(files) ? files.filter((file) => typeof file === "string") : [] };
}

// A new build's worker, installed and waiting; null: there is none, or the page has no worker.
async function nextWorker() {
  const address = workerAddress();
  const container = navigator.serviceWorker;
  const registration = address && container ? await container.getRegistration(new URL("./", address).href) : null;
  if (!registration) return null;
  await within(registration.update(), LIMIT_MS);
  const worker = registration.installing || registration.waiting;
  if (!worker) return null;
  const installed = new Promise((resolve, reject) => {
    const look = () => {
      if (worker.state === "redundant") reject(new Error("the new version could not be stored"));
      else if (worker.state !== "installing") resolve();
    };
    worker.addEventListener("statechange", look);
    look();
  });
  await within(installed, INSTALL_MS);
  return worker;
}
function activate(worker) {
  const active = new Promise((resolve) => {
    const look = () => (worker.state === "activated" || worker.state === "redundant") && resolve();
    worker.addEventListener("statechange", look);
    look();
  });
  worker.postMessage("dv-activate");
  return within(active, LIMIT_MS);
}

// Each file past the browser's cache, and into it. One that fails is left to the reload.
async function fetchAgain(files, base) {
  const left = files.map((file) => new URL(file, base).href);
  const next = async () => {
    for (let url = left.shift(); url; url = left.shift()) {
      await fetch(url, { cache: "reload", signal: AbortSignal.timeout(FILE_MS) }).then((answer) => answer.arrayBuffer()).catch(() => {});
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
}

// sessionStorage can be refused.
const tried = {
  get() {
    try {
      return sessionStorage.getItem(TRIED);
    } catch {
      return null;
    }
  },
  set(version) {
    try {
      sessionStorage.setItem(TRIED, version);
    } catch {
      // only a text depends on it
    }
  },
};

/**
 * root: the viewer's element. given: options.updates. keepsFiles: the page finds the study again by itself. leave() ->
 * Promise<boolean>: closes the session for a reload, false when the reader stays. say(text): where the viewer was, once it
 * is closed.
 */
export function watchUpdates({ root, given = {}, config, keepsFiles, leave, say }) {
  const listeners = new Set();
  const url = manifestAddress();
  const mayAsk = () => config.updates();
  let latest = null; // the newest version heard of
  let told = null; // the version the listeners were told of
  let askedAt = -Infinity;
  let timer = null;
  let isMissing = false;
  let isClosed = false;
  let reloading = null;
  let note = ""; // what the menu says of a reload

  const there = () => (isNewer(latest, VERSION) ? { running: VERSION, latest } : null);
  const isWanted = () => {
    try {
      const kept = JSON.parse(config.storage().getItem(SETTING));
      return !kept || kept.shown !== false;
    } catch {
      return true;
    }
  };

  // The markup is new with each study: found again each time.
  function paint() {
    if (isClosed) return;
    const line = root.querySelector("#btn-updates");
    if (line) {
      line.parentElement.hidden = !mayAsk();
      line.setAttribute("aria-checked", String(isWanted()));
    }
    const group = root.querySelector("#dv-update");
    if (!group) return;
    const found = there();
    group.hidden = !(reloading || (found && mayAsk() && isWanted()));
    if (!found) return;
    const failed = tried.get() === found.latest ? t("The page was loaded again for it, but the server still gave this version. It may take some minutes: try again later.") : "";
    const texts = {
      "dv-update-text": t("Version {latest} of the viewer is available. This page runs {running}.", found),
      "dv-update-note": note || failed || (keepsFiles ? t("You are asked first if work would be lost.") : t("You are asked first if work would be lost. Files from your computer have to be opened again.")),
    };
    for (const [id, text] of Object.entries(texts)) {
      const el = root.querySelector(`#${id}`);
      if (el.textContent !== text) el.textContent = text;
    }
    root.querySelector("#dv-update-reload").parentElement.classList.toggle("disabled", !!reloading);
  }

  function heard(version) {
    if (isClosed || !parts(version)) return;
    latest = version.trim().replace(/^v/, "");
    paint();
    const found = there();
    if (!found || told === found.latest) return;
    told = found.latest;
    for (const listener of [...listeners]) call(listener, found);
  }
  function call(listener, found) {
    try {
      listener({ ...found });
    } catch (error) {
      console.error("[viewer] a listener of the session threw", error);
    }
  }

  async function ask() {
    askedAt = Date.now();
    if (given.latest) return heard(await within(Promise.resolve(given.latest()), LIMIT_MS));
    if (!url) return;
    try {
      heard((await readManifest(url)).version);
    } catch (error) {
      isMissing = !!error.isMissing;
      throw error;
    }
  }
  async function check() {
    if (isClosed) throw new Error("the viewer is closed");
    await ask();
    return { running: VERSION, latest, isNewer: !!there() };
  }

  // By itself: when it is due, and somebody looks at the page.
  function look() {
    clearTimeout(timer);
    if (isClosed) return;
    timer = setTimeout(look, EVERY_MS);
    if (document.hidden || isMissing || reloading || !mayAsk() || Date.now() - askedAt < EVERY_MS) return;
    ask().catch(() => {}); // offline, say: asked again later
  }

  async function reloadNow() {
    let manifest = null;
    if (url) {
      manifest = await readManifest(url).catch((error) => {
        if (!given.latest) throw error;
      });
      if (manifest && !given.latest) heard(manifest.version);
    }
    const worker = await nextWorker();
    if (isClosed) return false;
    const found = { running: VERSION, latest };
    if (!(await leave())) return false;
    say(t("Loading the new version of the viewer..."));
    if (there()) tried.set(latest);
    // A host that names the version may have a folder for each: then these files are the old ones, and nothing is fetched.
    if (manifest && (!given.latest || isNewer(manifest.version, VERSION))) await fetchAgain(manifest.files, url);
    if (worker) await activate(worker).catch((error) => console.warn(`[viewer] the new version is not active yet: ${error.message}`));
    if (given.reload) {
      try {
        await given.reload(found);
        return true;
      } catch (error) {
        console.error("[viewer] updates.reload failed, the page is loaded again:", error);
      }
    }
    location.reload();
    return true;
  }
  function reload() {
    if (reloading) return reloading;
    if (isClosed) return Promise.reject(new Error("the viewer is closed"));
    note = t("Getting the new version...");
    reloading = reloadNow().then(
      (isDone) => {
        note = "";
        return isDone;
      },
      (error) => {
        note = t("The new version could not be loaded. Check the connection and try again.");
        throw error;
      },
    ).finally(() => {
      reloading = null;
      paint();
    });
    paint();
    return reloading;
  }

  const onClick = (event) => {
    const link = event.target.closest && event.target.closest("#dv-update-reload, #btn-updates, #dv-update-menu");
    if (!link) return;
    event.preventDefault();
    if (link.id === "btn-updates") {
      try {
        config.storage().setItem(SETTING, JSON.stringify({ shown: !isWanted() }));
      } catch (error) {
        console.warn("[viewer] the setting could not be stored:", error.message);
      }
      return paint();
    }
    event.stopPropagation(); // the menu stays: it says how far the reload is
    if (link.id === "dv-update-reload") reload().catch((error) => console.warn(`[viewer] ${error.message}`));
  };
  root.addEventListener("click", onClick);
  document.addEventListener("visibilitychange", look);
  const offConfig = config.onChange(paint);
  timer = setTimeout(look, FIRST_MS);
  paint();

  return {
    paint,
    on(listener) {
      listeners.add(listener);
      if (told) queueMicrotask(() => listeners.has(listener) && call(listener, there()));
      return () => listeners.delete(listener);
    },
    session: Object.freeze({
      running: VERSION,
      get latest() {
        return latest;
      },
      check,
      reload,
    }),
    close() {
      isClosed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", look);
      root.removeEventListener("click", onClick);
      root = null; // a host may keep the closed session
      offConfig();
      listeners.clear();
    },
  };
}
