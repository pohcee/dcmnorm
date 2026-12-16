// The viewer for a host's page (docs/viewer.md "Embedding", docs/viewer-host-contract.md section 2):
//
//   import { mount } from ".../src/index.js";
//   const session = await mount(element, { storage | provider | source, studyUid, sink, plugins, branding, ... });
//
// mount(element, options) -> Promise<session>: builds the viewer inside `element`, as large as it is (it needs a
// height), and starts it with DcmnormViewer.start (src/start.js: the options, and the session). It replaces what the
// element holds. The page needs nothing else: the markup (shell/markup.js), the styles (shell/viewer.css), the scripts
// (shell/load.js), the workers, the wasm module, the fonts and the images come from addresses relative to this module.
//   session.contract  "1.0", the contract version (major.minor)
//   session.opened    resolves with { studyUid } once the study is open (with a storage: once it is laid out)
//   session.on(event, fn) -> off(). "closed": the session has ended and the element is empty; with { reason }: "closed"
//                     (close() was called), or why the storage took the study back ("signed-out", "access", ...). The
//                     other events say how far the study has come (viewer/load-events.js, docs/viewer.md "Events")
//   session.close()   closes the viewer and leaves the element empty; then mount works again, there or elsewhere
// One viewer at a time on a page: mount rejects while one is there.
// An error the host can act on has a `code`: DV_CONTRACT_MISMATCH (options.storage is of another contract major;
// nothing was drawn), DV_UNSUPPORTED.
import { CONTRACT_MISMATCH, UNSUPPORTED } from "./errors.js";
import { MARKUP } from "./shell/markup.js";
import { loadScripts } from "./shell/load.js";
import { bindPage, discard } from "./shell/jquery-private.js";

/** The contract version this viewer implements. */
export const CONTRACT = "1.0";
const STYLES = new URL("./shell/viewer.css", import.meta.url).href;
const DV = (globalThis.DV = globalThis.DV || {});

const TURNED = "The page shows the viewer turned, skewed or mirrored: a position on an image would be wrong.";

let mounted = null; // the element in use, from the call of mount to the end of close

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

function checkOptions(options) {
  const { storage } = options;
  if (!storage) return;
  if (options.provider || options.source) throw new TypeError("mount takes one of storage, provider and source");
  const [, major] = /^(\d+)\.\d+$/.exec(storage.contract) || [];
  if (major !== CONTRACT.split(".")[0]) {
    throw coded(
      CONTRACT_MISMATCH,
      `the storage is made for contract ${storage.contract}, this viewer for ${CONTRACT}`,
    );
  }
  if (!options.studyUid) throw new TypeError("mount with a storage needs the studyUid to open");
  if (typeof FileSystemFileHandle === "undefined") {
    throw Object.assign(coded(UNSUPPORTED, "this browser can't read a storage's files (FileSystemFileHandle)"), {
      detail: "FileSystemFileHandle",
    });
  }
}

// The viewer's element, hidden until its styles are there. Style attributes are set through the style object: a policy
// without 'unsafe-inline' refuses them in HTML text.
function build() {
  const root = document.createElement("div");
  root.className = "dv-viewer local-viewer";
  root.style.visibility = "hidden";
  root.tabIndex = -1; // takes the focus, not in the order of Tab
  root.innerHTML = MARKUP.replaceAll(' style="', ' data-dv-style="');
  const apply = (parent) => {
    for (const el of parent.querySelectorAll("[data-dv-style]")) {
      el.style.cssText = el.getAttribute("data-dv-style");
      el.removeAttribute("data-dv-style");
    }
    for (const template of parent.querySelectorAll("template")) apply(template.content);
  };
  apply(root);
  // A reading station's primary window: the station's own window has the top bar (viewer.css .embedded-viewer).
  const station = globalThis.DVReadingStation;
  if (globalThis.DV_MODE !== undefined && globalThis.DV_MODE !== "local" && station && station.isChromeless(window)) {
    root.classList.add("embedded-viewer", "station-viewer");
  }
  return root;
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
      if (event.button !== 0 || !event.target.closest(".viewport-area") || !DV.isTurned()) return;
      event.preventDefault();
      event.stopPropagation();
      const note = root.appendChild(document.createElement("div"));
      note.className = "viewer-turned";
      note.setAttribute("role", "alert");
      note.textContent = TURNED;
    },
    true,
  );
}

function loadStyles(root) {
  return new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.onload = resolve;
    link.onerror = () => reject(new Error("the viewer's styles could not be loaded"));
    link.href = STYLES;
    root.prepend(link);
  });
}

/**
 * Loads the viewer's scripts and draws nothing, for a host that uses one of their DV* names before mount
 * (DVStudySource.register). mount does it by itself.
 * @param {Element} element where the <script> elements are while they load
 * @returns {Promise<void>}
 */
export function load(element) {
  return loadScripts(element);
}

/**
 * @param {Element} element the element the viewer fills; what it holds is replaced
 * @param {object} [options] DcmnormViewer.start's options (src/start.js)
 * @returns {Promise<object>} the session
 */
export async function mount(element, options = {}) {
  if (!element || element.nodeType !== 1 || !element.isConnected)
    throw new TypeError("mount needs an element of the page");
  if (mounted) throw new Error("the viewer is already started on this page: close() the running session first");
  checkOptions(options);
  mounted = element;
  const askedAt = performance.now();
  let root = build();
  let unbind = null;
  // Lets go of everything: a host may keep the closed session.
  const unmount = () => {
    if (unbind) unbind();
    discard(root);
    root = unbind = DV.root = mounted = null;
  };
  try {
    element.replaceChildren(root);
    await Promise.all([loadStyles(root), loadScripts(root)]);
    DV.root = root;
    if (DV.isTurned()) throw coded(UNSUPPORTED, TURNED);
    takePresses(root);
    unbind = bindPage();
    const listeners = new Set();
    let session = null;
    let close = null;
    let closing = null;
    let ended = null; // the event, once it was told
    const end = (reason) => {
      if (!closing) {
        // What the viewer shows is gone when this returns, not a moment later: a storage may have taken the study back.
        closing = close();
        close = null;
        unmount();
        closing = closing.then(() => {
          ended = { reason };
          for (const fn of [...listeners]) {
            try {
              fn(ended);
            } catch (error) {
              console.error("[viewer] a listener of the session threw", error);
            }
          }
          listeners.clear();
        });
      }
      return closing;
    };
    let revoked = null;
    session = await DV.DcmnormViewer.start({
      ...options,
      askedAt,
      onRevoked: (reason) => (close ? end(reason) : (revoked = reason)),
    });
    root.style.visibility = "";
    close = session.close;
    session.contract = CONTRACT;
    session.close = () => end("closed");
    const { on } = session;
    session.on = (event, fn) => {
      if (event !== "closed") return on(event, fn);
      if (ended) queueMicrotask(() => fn(ended));
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    if (revoked) end(revoked);
    return session;
  } catch (error) {
    unmount();
    throw error;
  }
}
