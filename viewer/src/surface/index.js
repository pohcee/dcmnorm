// The page for a second screen (docs/viewer-host-contract.md section 7, docs/viewer.md "More than one screen"). A host
// opens index.html beside this file, or a page of its own that loads this module and has nothing else on it, in a
// window it made with window.open. The viewer on the page that opened it, the owner, finds window.DVSurface there and
// draws into it. Everything of the study is the owner's: this page only holds elements, and covers them.
//
//   DVSurface.version                    1: what the owner asks for (surface-manager.js)
//   DVSurface.viewer                     the version of the viewer that this page is of: another one's owner loads it again
//   DVSurface.owned                      whether a viewer has the window
//   DVSurface.adopt(ownerWindow, lease)  -> handle: the window is this owner's from now on, empty and blank. lease: the
//                                        owner's own object. lease.studyUid names the study the owner shows right now,
//                                        null when it has none; lease.lost() is called when another viewer takes the
//                                        window, once none of this owner's elements is in it any more
//     handle.root                        the one element of the page: whatever goes into the window goes in here
//     handle.toolbar, .tools, .container   the elements in it for the toolbar's copy, its panels and the panes
//     handle.status                      the element for the status bar's copy, the window's bottom row
//     handle.show({ studyUid, patient, details })   uncovers the window. patient: one line of text saying who it is.
//                                        details: which of "name", "id" and "dob" the study has. The page writes the
//                                        line where the toolbar's copy doesn't show every one of them
//     handle.blank(message)              covers the window, at once -> Promise: the blank window has been presented
//     handle.release(message)            the same, and the window is nobody's: it stays open for the next owner
//     handle.showing, handle.live        whether it is uncovered; whether the window is still this owner's
//
// Patient safety: the window looks after itself. Every CHECK_MS, and when it comes back from anything that stops its
// clock, it looks at its owner: gone, or with another study than the one shown here, it blanks itself. An owner that is
// closed takes the window with it. It also blanks itself before the browser freezes it. No owner gets an element that
// an earlier one had: what that still does, it does to elements that aren't on the page.
//
// Its words are in the owner's language (src/viewer/i18n.js there, whose share() this takes): the window that opened
// it, at once, and each owner that adopts it. English until then. The page loads nothing for it.
import { VERSION as VIEWER } from "../version.js";

const DVI18n = (() => {
  let messages = null; // English text -> the owner's translation
  const fill = (text, params) =>
    params ? text.replace(/\{(\w+)\}/g, (all, name) => (Object.hasOwn(params, name) ? String(params[name]) : all)) : text;
  return {
    t: (text, params) => fill(messages && typeof messages[text] === "string" ? messages[text] : text, params),
    adopt: (shared) => {
      if (shared && typeof shared.language === "string") messages = shared.messages || null;
    },
  };
})();
const { t } = DVI18n;

const VERSION = 1;
const CHECK_MS = 200;
const PAUSE_MS = 500; // before the styles are asked for once more: a change of network breaks whatever is on its way
const LATE_MS = 10 * 1000; // what the owner waits for this page (surface-manager.js PAGE_MS)
const STYLES = new URL("../shell/viewer.css", import.meta.url).href;

const { body, documentElement: html } = document;
html.style.height = body.style.height = "100%";
body.style.margin = "0";
// What an owner could change beside its elements is put back for the next.
const asLoaded = {
  title: document.title,
  attributes: [html, body].map((el) => [el, ...["class", "style"].map((name) => [name, el.getAttribute(name)])]),
};

let view = null; // { root, content, toolbar, patientLine, tools, container, cover }: one owner's
let owner = null; // { window, document, lease, handle, unlisten }
let freeSince = Date.now(); // when it was last let go, or this page came
let last = null; // the window of the owner that let go of this one
let shown = null; // { studyUid, patient, details } while the window is meant to be uncovered
let frozen = false;
let coverShown = Promise.resolve(); // the last covering has been presented

// The language of a viewer's window, when it is one of this origin's (another's can't be read).
function speakAs(win) {
  try {
    if (win && win.DVI18n && typeof win.DVI18n.share === "function") DVI18n.adopt(win.DVI18n.share());
  } catch {
    // a page of another origin
  }
}
speakAs(window.opener);

const make = (className, parent, role) => {
  const el = document.createElement("div");
  el.className = className;
  if (role) el.setAttribute("role", role);
  if (parent) parent.appendChild(el);
  return el;
};

// Through the style object: it holds whatever the stylesheet says, also before that has loaded.
function setCovered(covered) {
  view.content.style.setProperty("display", covered ? "none" : "flex", "important");
  view.cover.style.setProperty("display", covered ? "flex" : "none", "important");
}

// A page with nothing on it but the cover, in place of everything that was there.
function renew(message) {
  if (shown) coverShown = presented();
  shown = null;
  const root = make("dv-viewer surface-page"); // the viewer's styles are for what is in a .dv-viewer element
  const content = make("surface-content", root);
  const toolbar = make("surface-toolbar", content);
  const patientLine = make("surface-patient", content);
  const area = make("surface-area", content);
  const tools = make("surface-tools", area);
  const container = make("viewport-grid", area);
  const status = make("surface-status", content);
  const cover = make("surface-cover", root, "status");
  cover.textContent = message;
  view = { root, content, toolbar, patientLine, tools, container, status, cover };
  setCovered(true);
  for (const el of [...html.children]) if (el !== body && el !== document.head) el.remove();
  body.replaceChildren(root);
  document.title = asLoaded.title;
  for (const [el, ...attributes] of asLoaded.attributes) {
    for (const [name, value] of attributes) {
      if (name === "style") el.style.cssText = value || ""; // a policy refuses it as text
      else if (value === null) el.removeAttribute(name);
      else el.setAttribute(name, value);
    }
  }
}

// A menu or a dialog of a pane is beside the content, and is the patient's too.
function blank(message) {
  if (shown) coverShown = presented();
  shown = null;
  view.patientLine.textContent = "";
  view.cover.textContent = message;
  setCovered(true);
  for (const el of [...view.root.children]) if (el !== view.content && el !== view.cover) el.remove();
}

// Two frames: the first one draws what was changed, the second comes after it is on the screen. A hidden window shows
// nothing.
function presented() {
  if (document.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      document.removeEventListener("visibilitychange", done);
      resolve();
    };
    document.addEventListener("visibilitychange", done);
    requestAnimationFrame(() => requestAnimationFrame(done));
  });
}

// The window is nobody's: nothing here holds on to the owner's page or is heard by it.
function letGo(message) {
  if (owner) {
    owner.unlisten();
    last = owner.window;
    owner = null;
    freeSince = Date.now();
  }
  renew(message);
}

// What became of the owner: "none", "closed", "gone" (another page in its window), "other" (another study, or none),
// "here".
function ownerState() {
  if (!owner) return "none";
  try {
    if (owner.window.closed) return "closed";
    if (owner.window.document !== owner.document) return "gone";
    return shown && owner.lease.studyUid !== shown.studyUid ? "other" : "here";
  } catch {
    return "gone"; // a page of another origin
  }
}

// Whether the toolbar's copy shows this detail of the patient, all of it.
function copyShows(detail) {
  const value = view.toolbar.querySelector(`#patient-info-meta [data-meta="${detail}"] .meta-value`);
  if (!value || !value.textContent.trim() || value.scrollWidth > value.clientWidth) return false;
  const box = value.getBoundingClientRect();
  const seen = view.toolbar.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && box.left >= seen.left - 1 && box.right <= seen.right + 1;
}

// Who it is, always: in the toolbar's copy, or where that has no room for it or not all of it, in a line of its own.
function namePatient() {
  const { details } = shown;
  const named = details.some((d) => d === "name" || d === "id") && details.every(copyShows);
  view.patientLine.hidden = named;
  const text = named ? "" : shown.patient;
  if (view.patientLine.textContent !== text) view.patientLine.textContent = text;
}

// Nobody has taken it: it says why that may be, and what to do.
function sayWaiting() {
  const text = t(
    "Waiting for the viewer. If it has a study open and nothing appears here: Reload this window, or open the screen again from the bar at the top of the viewer, if there is one.",
  );
  if (view.cover.textContent !== text) view.cover.textContent = text;
}

function check() {
  const state = ownerState();
  if (state === "none") {
    // The owner that let go was closed; or whoever opened this window (by its name) before it took it, maybe while this
    // page was loading still.
    if (last ? last.closed : !window.opener && window.name) window.close();
    else if (window.DVSurface && Date.now() - freeSince > LATE_MS) sayWaiting();
  } else if (state === "closed") {
    letGo(t("The viewer was closed."));
    window.close();
  } else if (state === "gone") letGo(t("Waiting for the viewer..."));
  else if (state === "other") blank(t("Loading the next study..."));
  else if (shown) namePatient();
}

// The earlier owner lives on: it stops drawing here now, not when it looks the next time.
function tell(earlier) {
  try {
    if (!earlier.window.closed && earlier.window.document === earlier.document) earlier.lease.lost();
  } catch (error) {
    console.warn("[surface] the viewer that had this window did not let go cleanly:", error && error.message);
  }
}

function adopt(ownerWindow, lease) {
  const earlier = owner;
  const onLeave = () => {
    if (mine()) letGo(t("Waiting for the viewer..."));
  };
  ownerWindow.addEventListener("pagehide", onLeave);
  speakAs(ownerWindow);
  renew(t("Loading..."));
  const { root, toolbar, tools, container, status } = view;
  const mine = () => !!owner && owner.handle === handle;
  const handle = {
    root,
    toolbar,
    tools,
    container,
    status,
    get live() {
      return mine();
    },
    get showing() {
      return mine() && !!shown && !frozen;
    },
    show({ studyUid, patient, details }) {
      if (!mine()) throw new Error("this window has another owner");
      if (!studyUid || lease.studyUid !== studyUid) throw new Error("the owner shows another study");
      if (!String(patient || "").trim()) throw new Error("a window has to say which patient it shows");
      shown = { studyUid, patient: String(patient), details: [...(details || [])] };
      setCovered(frozen);
      namePatient();
    },
    blank(message = "") {
      if (mine()) blank(message);
      return coverShown;
    },
    release(message = t("Waiting for the viewer...")) {
      if (mine()) letGo(message);
      return coverShown;
    },
  };
  owner = {
    window: ownerWindow,
    document: ownerWindow.document,
    lease,
    handle,
    unlisten() {
      try {
        ownerWindow.removeEventListener("pagehide", onLeave);
      } catch {
        // another origin now, and its listeners are gone with the page
      }
    },
  };
  if (earlier) {
    earlier.unlisten();
    tell(earlier);
  }
  return handle;
}

// A frozen window's clock stands still, and it may be on the screen: it is covered for as long as that lasts.
document.addEventListener("freeze", () => {
  frozen = true;
  setCovered(true);
});
document.addEventListener("resume", () => {
  frozen = false;
  check();
  if (shown) setCovered(false);
});
document.addEventListener("visibilitychange", check);
window.addEventListener("focus", check);
window.addEventListener("pageshow", check);
setInterval(check, CHECK_MS);

renew(t("Waiting for the viewer..."));

// Nobody has the window before the styles are there: it can say so.
const late = setTimeout(() => {
  view.cover.textContent = t(
    "The viewer's styles have not arrived. Reload this window, or open the screen again from the bar at the top of the viewer, if there is one.",
  );
}, LATE_MS);

// Only with the styles: panes are laid out by them.
function styled() {
  clearTimeout(late);
  freeSince = Date.now();
  view.cover.textContent = t("Waiting for the viewer...");
  for (const el of document.querySelectorAll("meta[data-until-styled]")) el.remove();
  window.DVSurface = Object.freeze({
    version: VERSION,
    viewer: VIEWER,
    adopt,
    get owned() {
      return !!owner;
    },
  });
}

// One that is refused is tried once more; one that never comes ends only with the page, which the owner loads again.
function loadStyles(triesLeft) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.onload = styled;
  link.onerror = () => {
    link.remove();
    if (triesLeft > 0) {
      setTimeout(loadStyles, PAUSE_MS, triesLeft - 1);
      return;
    }
    clearTimeout(late);
    view.cover.textContent = t(
      "The viewer's styles could not be loaded. Reload this window, or open the screen again from the bar at the top of the viewer, if there is one.",
    );
  };
  link.href = STYLES;
  document.head.appendChild(link);
}
loadStyles(1);
