// The viewer for a host's page (docs/viewer.md "Embedding", docs/viewer-host-contract.md section 2):
//
//   import { mount } from ".../src/index.js";
//   const session = await mount(element, { storage | provider | source, studyUid, sink, plugins, branding, ... });
//
// mount(element, options) -> Promise<session>: builds the viewer inside `element`, as large as it is (it needs a
// height), and starts it with DcmnormViewer.start (src/start.js: the options, and the session). It replaces what the
// element holds. The page needs nothing else: the markup (shell/markup.js), the styles (shell/viewer.css), the scripts
// (shell/load.js), the workers, the wasm module, the fonts and the images come from addresses relative to this module.
//   session.contract  "1.5", the contract version (major.minor)
//   session.opened    resolves with { studyUid } once the study is open (with a storage: once it is laid out)
//   session.on(name, fn) -> off(). "closed": the session has ended and the element is empty; with { reason }: "closed"
//                     (close() was called), or why the storage took the study back ("signed-out", "access", ...).
//                     "layout-changed", session.layout and session.windows: src/start.js. The others say how far the
//                     study has come (viewer/load-events.js, docs/viewer.md "Events")
//   session.view      .state(pane), .open(reference, { onMissing }), .capture(pane): what the panes show, as an
//                     extension's ctx.session.view
//   session.playback  .start({ pane, fps }), .stop({ pane }), .state(pane): a pane's cine, through frames or through time
//   session.commands  .run(id, { pane }) -> whether it did something: a command that has a key (config.shortcuts)
//   session.reading   reading protocols (src/reading): .list(), .start(idOrProtocol, { mode, step, marks, autoplay }), .next(), .previous(), .goTo(stepId), .resume(),
//                     .stop(), .state(), .autoplay(on), .record({ name }), .import(file), .export(id), .remove(id), .toSkill(id). session.on("reading-changed")
//   session.useRecording  .start(), .stop() -> file, .state(): which controls and keys the reader uses and when, with config.allow.recordUse
//   session.configure(partial)  changes options.config while the viewer runs: what `partial` names, the rest stays
//   session.updates   .running, .latest, .check(), .reload(): whether the site has a newer version (updates.js)
//   session.hanging   .edit(id) shows a hanging protocol in the viewer's dialog -> whether there is one;
//                     .saveCurrentAs({ name, scope, auto, match | studies }) -> Promise of the protocol saved of what is
//                     on screen; .list() -> the reader's and the organisation's; .refresh() -> Promise of them, read again
//                     where they are kept (session.on("protocols-changed") tells of changes); .exportDicom(id) -> Promise of the bytes of a DICOM Hanging Protocol file;
//                     .importDicom(bytes, { scope }) -> Promise of { protocol, notes }, the protocol of such a file saved
//   session.settings  .export() -> Promise of the reader's settings and own protocols (SettingsFile), to keep or to take to
//                     another computer; .import(file) -> Promise of what was used of one
//   session.overlayRules  the rules of the text on the images: .get() -> those that count, in order; .explain(pane) -> which rule
//                     gave each corner of a pane; .edit() shows the editor. session.on("overlay-rules-changed") tells of changes
//   session.setStudyRoles(roles)  what the host calls the patient's studies, { [studyUid]: "baseline" }: all of them at
//                     once, as options.studyRoles; openStudy(uid, { studyRoles }) takes those for the next study
//   session.openStudy(studyUid)   with a storage: the session goes on with another study of it (docs/viewer.md "The next
//                     study"). -> Promise of true once it is laid out, or of false when the reader was asked (work
//                     no draft can keep, an extension's objection) and stays;
//                     openStudy(uid, { ask: false }) asks nobody. Rejects as `opened` does when the study can't be
//                     opened, which leaves the viewer without one, and with an AbortError when another call came after
//                     it (also while the reader was asked, whatever the answer) or the session was closed.
//                     session.opened is from then on that of the new study
//   session.close()   closes the viewer and leaves the element empty; then mount works again, there or elsewhere.
//                     -> Promise of true, or of false when work would be lost (no draft can keep it) or an extension
//                     objected, and the reader stays; work that a draft keeps is written as it closes, without a
//                     question. close({ ask: false }) asks nobody, and so it is when the storage takes the study back
// options.config (src/config/schema.js) is the host's settings, options.stores (src/config/stores.js) where it keeps
// things, options.extensions ([{ id, activate(ctx) }], src/extensions/) what it adds to the viewer. What of them can't
// be used is named on the console and left out: it never keeps the study from opening.
// One viewer at a time on a page: mount rejects while one is there.
// An error the host can act on has a `code`: DV_CONTRACT_MISMATCH (options.storage is of another contract major;
// nothing was drawn), DV_UNSUPPORTED, DV_LOAD_FAILED (a script or the styles could not be loaded, or none of
// them came for a minute; the element says so, and mount may be called again). `opened` has its own (src/start.js).
import { viewerConfig } from "./config/apply.js";
import { viewerExtensions } from "./extensions/page.js";
import { CONTRACT_MISMATCH, LOAD_FAILED, UNSUPPORTED } from "./errors.js";
import { MARKUP } from "./shell/markup.js";
import { loadScripts } from "./shell/load.js";
import { leaveLanguage, translate, useLanguage } from "./shell/language.js";
import { loadAll, preload } from "./shell/loading.js";
import { bindPage, discard, empty } from "./shell/jquery-private.js";
import { FEATURES } from "./features.js";
import { VERSION, problemOf, watchUpdates } from "./updates.js";
import "./viewer/start-sources.js"; // DVStartSources: the options are checked before the scripts are loaded

/** The contract version this viewer implements. */
export const CONTRACT = "1.5";
/** The optional parts of the contract this viewer has (src/features.js). */
export { FEATURES };
/** The version of these files (src/version.js). */
export { VERSION };
const STYLES = new URL("./shell/viewer.css", import.meta.url).href;
const DV = (globalThis.DV = globalThis.DV || {});
DV.viewerVersion = VERSION; // for surface-manager.js
const { DVI18n } = globalThis; // src/viewer/i18n.js, which shell/language.js imports
const { t } = DVI18n;

const SLOW_MS = 2000;
const CLASSES = "dv-viewer local-viewer";
const TURNED = "The page shows the viewer turned, skewed or mirrored: a position on an image would be wrong.";

let mounted = null; // the element in use, from the call of mount to the end of close

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

const PERSISTENCE = ["browser", "none"];
const CHROMES = ["full", "compact"];

function checkOptions(options) {
  if (options.persistence !== undefined && !PERSISTENCE.includes(options.persistence))
    throw new TypeError(`persistence is "browser" or "none", not ${JSON.stringify(options.persistence)}`);
  if (options.chrome !== undefined && !CHROMES.includes(options.chrome))
    throw new TypeError(`chrome is "full" or "compact", not ${JSON.stringify(options.chrome)}`);
  const { windows } = options;
  if (windows !== undefined && (windows === null || typeof windows !== "object" || ("linked" in windows && typeof windows.linked !== "boolean")))
    throw new TypeError("windows is { linked: boolean }");
  const amiss = problemOf(options.updates);
  if (amiss) throw new TypeError(amiss);
  const { startScreen, storage } = options;
  if (startScreen !== undefined && (startScreen === null || typeof startScreen !== "object")) throw new TypeError("startScreen is { sources }");
  const wrong = startScreen && globalThis.DVStartSources.problem(startScreen.sources);
  if (wrong) throw new TypeError(wrong);
  if (!storage) return;
  if (options.provider || options.source) throw new TypeError("mount takes one of storage, provider and source");
  checkStorage(storage);
  if (!options.studyUid) throw new TypeError("mount with a storage needs the studyUid to open");
}

// Also of one that a source of the start screen opens.
function checkStorage(storage) {
  const [, major] = /^(\d+)\.\d+$/.exec(storage.contract) || [];
  if (major !== CONTRACT.split(".")[0]) {
    throw coded(
      CONTRACT_MISMATCH,
      `the storage is made for contract ${storage.contract}, this viewer for ${CONTRACT}`,
    );
  }
  if (typeof FileSystemFileHandle === "undefined") {
    throw Object.assign(coded(UNSUPPORTED, "this browser can't read a storage's files (FileSystemFileHandle)"), {
      detail: "FileSystemFileHandle",
    });
  }
}

// chrome "compact" (docs/viewer-host-contract.md section 2): no top bar. What of it a reader uses is at the end of the
// toolbar's row, in this order: the notice, the one about a newer version, what Save says, Save, Help, Open... The logo is at the row's start only when
// the host's branding gives one. The elements are moved, not copied: their ids, their handlers and branding.js's
// [data-dv-brand] work as in the top bar.
const COMPACT_END = ["local-topbar-notice", "dv-update", "dv-save-note", "dv-save-group", "local-help-link", "local-btn-open"];

function classesOf(chrome) {
  return chrome.compact ? `${CLASSES} dv-chrome-compact` : CLASSES;
}

function shape(root, chrome) {
  if (!chrome.compact) return;
  const bar = root.querySelector("#patient-info-bar");
  const end = document.createElement("div");
  end.className = "dv-chrome-end";
  end.id = "dv-chrome-end";
  for (const id of COMPACT_END) {
    const el = root.querySelector(`#${id}`);
    if (el) end.append(el);
  }
  bar.append(end);
  bar.setAttribute("data-dv-chrome", "compact"); // copied with the row to another screen (ToolbarMirror)
  const home = chrome.logo && root.querySelector(".dv-brand-home");
  if (home) {
    home.classList.add("dv-chrome-logo");
    bar.prepend(home);
  }
}

// Compact: the start screen (no study open) begins under the toolbar's row, not over it, so that what the row has of
// the top bar (Help, Open...) is there to use. The row's height changes with the width (it may take two lines) and with
// the bar above it about other screens: its bottom is followed. -> what stops that.
function followRow(root, chrome) {
  if (!chrome.compact || typeof ResizeObserver !== "function") return () => {};
  const bar = root.querySelector("#patient-info-bar");
  if (!bar) return () => {};
  const place = () => {
    const below = bar.getBoundingClientRect().bottom - root.getBoundingClientRect().top;
    root.style.setProperty("--dv-start-top", `${Math.max(0, Math.round(below))}px`);
  };
  const observer = new ResizeObserver(place);
  observer.observe(root);
  observer.observe(bar);
  const surfaceBar = new MutationObserver(place); // the bar about other screens comes and goes above the row
  surfaceBar.observe(root.querySelector(".viewer-shell") || root, { childList: true });
  place();
  return () => {
    observer.disconnect();
    surfaceBar.disconnect();
  };
}

// The host's name and logo (options.branding) in the markup before it is anywhere: the viewer's own logo is never
// asked for, and so never shown while the host's comes. The rest of the branding is DVBranding's (src/start.js).
function brand(markup, branding) {
  const { name, logoUrl } = branding || {};
  if (typeof name === "string" && name) {
    for (const el of markup.querySelectorAll("[data-dv-brand=name]")) el.textContent = name;
    for (const el of markup.querySelectorAll("img[data-dv-brand=logo]")) el.setAttribute("alt", name);
  }
  if (typeof logoUrl === "string" && logoUrl) for (const el of markup.querySelectorAll("img[data-dv-brand=logo]")) el.setAttribute("src", logoUrl);
}

// The markup was made before the language was known: its texts in the language, and the language on the element.
function speak(root) {
  translate(root);
  const language = DVI18n.language();
  if (language !== "en") root.setAttribute("lang", language);
}

// The viewer's element; cover() keeps it its dark background until its styles are there. Style attributes are set
// through the style object: a policy without 'unsafe-inline' refuses them in HTML text. The markup is parsed in a
// <template>, where nothing is loaded, and branded there.
function build(chrome, branding) {
  const root = document.createElement("div");
  root.className = classesOf(chrome);
  root.tabIndex = -1; // takes the focus, not in the order of Tab
  const parsed = document.createElement("template");
  parsed.innerHTML = MARKUP.replaceAll(' style="', ' data-dv-style="');
  const apply = (parent) => {
    for (const el of parent.querySelectorAll("[data-dv-style]")) {
      el.style.cssText = el.getAttribute("data-dv-style");
      el.removeAttribute("data-dv-style");
    }
    for (const template of parent.querySelectorAll("template")) apply(template.content);
  };
  apply(parsed.content);
  translate(parsed.content);
  brand(parsed.content, branding);
  root.append(parsed.content);
  shape(root, chrome);
  return root;
}

// The markup as new in the same element: nothing of a study that was open is left in it, whatever wrote it there. The
// styles stay loaded. The host's slot in the status bar is the same element, with what the host put in it.
function renew(root, chrome, branding) {
  const slot = root.querySelector("#dv-status-slot");
  if (slot) slot.remove();
  empty(root, "link");
  root.className = classesOf(chrome);
  const made = build(chrome, branding);
  const fresh = slot && made.querySelector("#dv-status-slot");
  if (fresh) fresh.replaceWith(slot);
  root.append(...made.childNodes);
}

// Until its styles are there the viewer's element is its dark background alone, from the first frame: no frame of the
// host's page shows through, and nothing of the markup unstyled. Set through the style object (a policy without
// 'unsafe-inline' refuses style attributes in HTML text). -> what uncovers it, once.
function cover(root) {
  const children = [...root.children];
  root.style.background = DARK;
  root.style.colorScheme = "dark";
  for (const child of children) child.style.visibility = "hidden";
  root.setAttribute("data-dv-loading", "");
  return () => {
    root.removeAttribute("data-dv-loading");
    root.style.background = root.style.colorScheme = "";
    for (const child of children) child.style.visibility = "";
  };
}

// A study that the host opens is to come as one picture (DV.RevealGate, which goes on with this cover once the study's own
// viewer is there): the bars aren't shown without it, for COVER_MS at most. The start screen is above it.
const COVER_MS = 1000;
let coverTimer = null; // of the latest opening: there is one viewer in a page
function coverOpening(root) {
  root.classList.add("dv-covered");
  clearTimeout(coverTimer);
  coverTimer = setTimeout(() => {
    if (!root.classList.contains("dv-opening")) uncover(root);
  }, COVER_MS);
}
function uncover(root) {
  if (root.classList.contains("dv-covered")) root.classList.replace("dv-covered", "dv-uncovered"); // and not again for this opening
}

// What a press in the viewer does before anything in it has the press.
function takePresses(root) {
  root.addEventListener(
    "mousedown",
    (event) => {
      // The keys after it are the viewer's: a pane keeps the browser from moving the focus, which can be on a control
      // of the page or on an element of it around the viewer. With the focus nowhere they are the viewer's already.
      const focused = root.getRootNode().activeElement || document.activeElement;
      if (focused && focused !== document.body && !root.contains(focused)) root.focus({ preventScroll: true });
      // A page can turn the viewer after it is mounted: a measurement would be drawn elsewhere than it is made.
      const told = root.querySelector(".viewer-turned");
      if (told) told.remove();
      // The other buttons have a tool only by the config: without one the right one opens the pane's menu.
      const draws = event.button === 0 || viewerConfig.mouseMode(event.button);
      if (!draws || !event.target.closest(".viewport-area") || !DV.isTurned()) return;
      event.preventDefault();
      event.stopPropagation();
      const note = root.appendChild(document.createElement("div"));
      note.className = "viewer-turned";
      note.setAttribute("role", "alert");
      note.textContent = t("The page shows the viewer turned, skewed or mirrored: a position on an image would be wrong.");
    },
    true,
  );
}

async function loadStyles(root, signal) {
  const opts = { signal, whatOf: () => "styles" };
  const [address] = await preload([STYLES], "style", root, opts);
  const make = (href) => {
    const link = Object.assign(document.createElement("link"), { rel: "stylesheet", href });
    root.prepend(link);
    return link;
  };
  await loadAll([address], make, opts);
}

const DARK = "#0d1117"; // the viewer's --bg-darker

// The root is covered until the viewer starts. On a slow line that takes long enough to say what goes on.
function sayLoading(root) {
  const note = document.createElement("p");
  note.setAttribute("role", "status");
  note.style.cssText =
    "visibility: visible; position: absolute; margin: 0; padding: 24px; font: 14px/1.5 sans-serif; color: #c9d1d9; " +
    `background: ${DARK}`;
  const timer = setTimeout(() => {
    note.textContent = t("Loading the viewer..."); // in the language once its catalog is there
    root.append(note);
  }, SLOW_MS);
  return () => {
    clearTimeout(timer);
    note.remove();
  };
}

// What the person sees where the viewer could not be loaded: its text, and the place. The next mount replaces it.
function failedText(error) {
  return t("The viewer could not be loaded: {reason}. Check the connection and open the study again.", {
    reason: error.message,
  });
}
function sayFailed(element, said, role = "alert") {
  const text = document.createElement("p");
  text.setAttribute("role", role);
  text.style.cssText = "margin: 0; padding: 24px; font: 14px/1.5 sans-serif; color: #c9d1d9; background: #0d1117";
  text.textContent = said;
  element.replaceChildren(text);
}

/**
 * Loads the viewer's scripts and draws nothing, for a host that uses one of their DV* names before mount
 * (DVStudySource.register). mount does it by itself.
 * @param {Element} element an element of the page, where the <link> and <script> elements are while they load
 * @returns {Promise<void>}
 */
export function load(element) {
  return loadScripts(element);
}

/**
 * @param {Element} element the element the viewer fills; what it holds is replaced
 * @param {object} [options] DcmnormViewer.start's options (src/start.js), config, stores and extensions
 * @returns {Promise<object>} the session
 */
export async function mount(element, options = {}) {
  if (!element || element.nodeType !== 1 || !element.isConnected)
    throw new TypeError("mount needs an element of the page");
  if (mounted) throw new Error("the viewer is already started on this page: close() the running session first");
  checkOptions(options);
  mounted = element;
  const askedAt = performance.now();
  const chrome = {
    compact: options.chrome === "compact",
    logo: !!(options.branding && options.branding.logoUrl),
  };
  let root = build(chrome, options.branding);
  if (options.storage || options.provider || options.source) coverOpening(root);
  let unbind = null;
  let updates = null;
  // Lets go of everything: a host may keep the closed session.
  const unmount = () => {
    if (updates) updates.close();
    viewerExtensions.close();
    viewerConfig.close();
    leaveLanguage();
    if (unbind) unbind();
    discard(root);
    root = unbind = DV.root = mounted = null;
  };
  try {
    element.replaceChildren(root);
    const shown = cover(root);
    const isLoaded = sayLoading(root);
    const loading = new AbortController();
    try {
      await Promise.all([
        loadStyles(root, loading.signal),
        loadScripts(root, loading.signal),
        useLanguage(options.config, root, loading.signal).then(() => speak(root)),
      ]);
    } catch (error) {
      loading.abort(error); // the other of the two ends with it
      throw error;
    } finally {
      isLoaded();
    }
    DV.root = root;
    if (DV.isTurned()) throw coded(UNSUPPORTED, TURNED);
    takePresses(root);
    const bindAll = () => {
      const offPage = bindPage();
      const offRow = followRow(root, chrome);
      return () => {
        offPage();
        offRow();
      };
    };
    unbind = bindAll();
    const plugins = viewerConfig.open(root, options);
    viewerExtensions.open(options.extensions);
    const listeners = new Set(); // of "closed"
    let ended = null; // the event, once it was told
    let close = null;
    let closing = null;
    let why = null; // the first reason: what an extension does as it goes is no other
    const shut = (reason) => {
      if (!closing) {
        why = why || reason;
        viewerExtensions.close(); // while everything it is about is still there
        if (closing) return closing; // an extension's own code closed the session meanwhile
        // What the viewer shows is gone when this returns, in every window, not a moment later: a storage may have
        // taken the study back.
        closing = close();
        close = null;
        unmount();
        closing = closing.then(() => {
          ended = { reason: why };
          for (const fn of [...listeners]) {
            try {
              fn(ended);
            } catch (error) {
              console.error("[viewer] a listener of the session threw", error);
            }
          }
          listeners.clear();
          return true;
        });
      }
      return closing;
    };
    let revoked = null;
    let turn = 0; // counts the calls of openStudy: the last one wins
    let open = null; // { uid, failed }: the study that is open or being opened
    const session = await DV.DcmnormViewer.start({
      ...options,
      askedAt,
      checkStorage,
      plugins: { ...options.plugins, ...plugins },
      onOpened: () => {
        if (open) open.failed = false; // after "Try again"
        try {
          if (!closing) viewerExtensions.start();
        } catch (error) {
          console.error("[viewer] the extensions could not be started:", error); // the study is open all the same
        }
      },
      // As close({ ask: false }): nobody is asked, and a question that is open goes.
      onRevoked: (reason) => (close ? shut(reason) : (revoked = reason)),
      renew: () => {
        unbind();
        renew(root, chrome, options.branding);
        coverOpening(root);
        unbind = bindAll();
        viewerConfig.renew();
        if (updates) updates.paint();
      },
    });
    shown();
    close = session.close;
    session.contract = CONTRACT;
    session.features = FEATURES;
    // `opened` of the study: the extensions are started at the end of each opening that went well (onOpened above), also
    // after the reader's "Try again", whose opening is another promise.
    const followed = (uid, opening) => {
      const mine = (open = { uid, failed: false });
      session.opened = opening;
      session.opened.catch(() => {
        mine.failed = true;
        if (open === mine && root) uncover(root); // the page says why
      });
    };
    followed(options.studyUid, session.opened);
    const { on } = session;
    session.on = (name, fn) => {
      const isRead = viewerExtensions.EVENTS.includes(name);
      const isRules = name === "overlay-rules-changed";
      const isUpdate = name === "update-available";
      if (name !== "closed" && !isRead && !isRules && !isUpdate) return on(name, fn);
      if (typeof fn !== "function") throw new TypeError("session.on needs a function");
      if (isRead) return closing ? () => {} : viewerExtensions.hear(name, fn);
      if (isRules) return closing ? () => {} : viewerConfig.overlays.on(fn);
      if (isUpdate) return closing ? () => {} : updates.on(fn);
      if (ended) queueMicrotask(() => fn(ended));
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    // Of this session only: another one may be open when a host still has this one.
    const { view } = viewerExtensions;
    session.view = Object.freeze({
      state: (pane) => (closing ? null : view.state(pane)),
      open: async (reference, options) => (closing ? false : view.open(reference, options)),
      capture: async (pane) => (closing ? null : view.capture(pane)),
    });
    const { playback, commands } = viewerExtensions;
    session.playback = Object.freeze({
      start: (given) => !closing && playback.start(given),
      stop: (given) => void (closing || playback.stop(given)),
      state: (pane) => (closing ? null : playback.state(pane)),
    });
    // A viewer that is closing, or has no study yet, has none.
    const reading = () => (closing ? null : DV.reading);
    const needReading = () => {
      if (!reading()) throw new Error(closing ? "the viewer is closed" : "no study is open");
      return reading();
    };
    session.reading = Object.freeze({
      list: () => (reading() ? reading().list() : []),
      start: async (given, how) => needReading().start(given, how),
      next: async () => !!reading() && reading().next(),
      previous: async () => !!reading() && reading().previous(),
      goTo: async (stepId) => !!reading() && reading().goTo(stepId),
      resume: async () => !!reading() && reading().resume(),
      stop: () => void (reading() && reading().stop()),
      state: () => (reading() ? reading().state() : null),
      autoplay: (on = true) => !!reading() && reading().autoplay(!!on),
      record: async (given) => needReading().record(given),
      import: async (given) => needReading().import(given),
      export: (id) => needReading().export(id),
      remove: async (id) => needReading().remove(id),
      toSkill: (id) => needReading().toSkill(id),
    });
    const use = () => (closing ? null : DV.useRecording);
    session.useRecording = Object.freeze({
      start: () => !!use() && use().start(),
      stop: () => (use() ? use().stop() : null),
      state: () => (use() ? use().state() : { recording: false, ms: 0, events: 0 }),
    });
    session.commands = Object.freeze({ run: (id, given) => !closing && commands.run(id, given) });
    session.segmentations = viewerExtensions.segmentations;
    session.parametricMaps = viewerExtensions.parametricMaps;
    const { objects } = viewerExtensions;
    session.objects = Object.freeze({
      list: () => (closing ? [] : objects.list()),
      setShown: async (sop, shown) => (closing ? false : objects.setShown(sop, shown)),
    });
    session.configure = (partial) => {
      if (!closing) viewerConfig.configure(partial);
    };
    session.settings = {
      export: async () => {
        if (closing) throw new Error("the viewer is closed");
        return DV.exportSettings();
      },
      import: async (file) => {
        if (closing) throw new Error("the viewer is closed");
        return DV.importSettings(file);
      },
    };
    session.overlayRules = {
      get: () => (closing ? [] : viewerConfig.overlays.get()),
      explain: (pane) => (closing ? null : viewerConfig.overlays.explain(pane)),
      edit: () => !closing && viewerConfig.overlays.edit(),
    };
    session.setStudyRoles = (roles) => {
      if (!closing) viewerConfig.setStudyRoles(roles);
    };
    session.hanging = {
      edit: (id) => !closing && DV.editProtocol(id),
      saveCurrentAs: async (given) => {
        if (closing) throw new Error("the viewer is closed");
        return DV.saveProtocol(given || {});
      },
      list: () => (closing ? [] : DV.listProtocols()),
      refresh: async () => {
        if (closing) throw new Error("the viewer is closed");
        return DV.refreshProtocols();
      },
      exportDicom: async (id) => {
        if (closing) throw new Error("the viewer is closed");
        return DV.exportProtocol(id);
      },
      importDicom: async (bytes, given) => {
        if (closing) throw new Error("the viewer is closed");
        return DV.importProtocol(bytes, given || {});
      },
    };
    const { openStudy } = session;
    session.openStudy = async (studyUid, given) => {
      if (!options.storage) throw new TypeError("openStudy is for a session with a storage");
      if (typeof studyUid !== "string" || !studyUid) throw new TypeError("openStudy needs the studyUid to open");
      const aborted = (text) => Object.assign(new Error(text), { name: "AbortError" });
      const mine = ++turn;
      // Never in the middle of what called it: that may be the viewer's own code, leaving a study.
      await null;
      const check = () => {
        if (closing) throw aborted("the viewer was closed");
        if (mine !== turn) throw aborted("another study was opened instead");
      };
      check();
      if (open.uid === studyUid && !open.failed) {
        viewerExtensions.withdraw(); // nobody leaves it any more
        if (given && given.studyRoles) viewerConfig.setStudyRoles(given.studyRoles);
        await session.opened;
        return true;
      }
      // As close(): the reader is asked for work no draft can keep and for an extension's objection; work that a draft
      // keeps is written as the study is left. The windows on other screens take no input until the study is left or
      // the reader stays.
      const held = viewerExtensions.holdWindows();
      try {
        const asks = !(given && given.ask === false) && (await viewerExtensions.asksOnceDrafted("change-study", true));
        check();
        if (asks) {
          const mark = viewerExtensions.edits();
          const go = await viewerExtensions.before("change-study", true);
          check(); // overtaken meanwhile: aborted, whatever the answer was
          if (!go) return false;
          // What changed while the question stood is written to the draft, or asked about again.
          const sure = await viewerExtensions.confirmLeave("change-study", mark);
          check();
          if (!sure) return false;
        }
        viewerExtensions.leave(); // while everything the panels are about is still there
        check();
        viewerConfig.setStudyRoles(given && given.studyRoles); // the words were for the studies of the one that was left
        followed(studyUid, openStudy(studyUid));
      } finally {
        held();
      }
      await session.opened;
      return true;
    };
    // The host's element in the status bar (docs/viewer-host-contract.md section 2): its controls share that row. The same
    // element for the whole session, also across openStudy(); the row is always there, in every window.
    session.statusSlot = () => {
      if (closing) throw new Error("the viewer is closed");
      return root.querySelector("#dv-status-slot");
    };
    session.unsaved = () => viewerExtensions.wouldLose();
    session.drafted = () => viewerExtensions.drafted();
    session.save = async (given) => {
      const mine = open;
      const study = (given && given.study) || mine.uid; // none with files that the reader opens
      // While the study is being opened its draft, and what it has, aren't there yet.
      await Promise.resolve(session.opened).catch(() => {});
      const there = !closing && open === mine && !mine.failed && (!mine.uid || study === mine.uid);
      return viewerExtensions.save(there, study);
    };
    const end = async (given, reason) => {
      // The reader is asked for work that would be lost (no draft can keep it: the draft is written first, and waited
      // for up to 5 s) and for an extension's objection; work that a draft keeps is written as the study closes.
      // With nothing unsaved it is decided at once: a close() called by an extension as it is activated ends the
      // session before the next one is.
      let ask = !closing && !(given && given.ask === false) && viewerExtensions.asksOnceDrafted("close", true);
      if (ask === false) return shut(reason);
      const held = viewerExtensions.holdWindows(); // as openStudy()
      try {
        if (typeof ask.then === "function") ask = await ask;
        if (ask) {
          const mark = viewerExtensions.edits();
          if (!(await viewerExtensions.before("close", true))) return closing || false;
          if (!(await viewerExtensions.confirmLeave("close", mark))) return closing || false;
        }
        return shut(reason);
      } finally {
        held();
      }
    };
    session.close = (given) => end(given, "closed");
    updates = watchUpdates({
      root,
      given: options.updates,
      config: viewerConfig,
      keepsFiles: !!options.storage,
      leave: () => end(null, "reload"),
      say: (text) => {
        if (element.isConnected && !mounted) sayFailed(element, text, "status");
      },
    });
    session.updates = updates.session;
    if (revoked) shut(revoked);
    return session;
  } catch (error) {
    const said = error.code === LOAD_FAILED ? failedText(error) : ""; // before the language goes with the viewer
    if (said) error.tryAgain = t("Try again"); // the button of a page that has one (app/page.js)
    unmount();
    if (said) sayFailed(element, said);
    throw error;
  }
}
