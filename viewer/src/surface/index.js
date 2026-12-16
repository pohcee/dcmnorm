// The page for a second screen (docs/viewer-host-contract.md section 7, docs/viewer.md "More than one screen"). A host
// opens index.html beside this file, or a page of its own that loads this module and has nothing else on it, in a
// window it made with window.open. The viewer on the page that opened it, the owner, finds window.DVSurface there and
// draws into it. Everything of the study is the owner's: this page only holds elements, and covers them.
//
//   DVSurface.version                    1: what the owner asks for (surface-manager.js)
//   DVSurface.adopt(ownerWindow, lease)  -> handle: the window is this owner's from now on, empty and blank. An earlier
//                                        owner's handle does nothing any more. lease: { studyUid }, the owner's own
//                                        object, which names the study the owner shows right now, null when it has none
//     handle.toolbar, .tools, .container   the elements for the toolbar's copy, its panels and the panes
//     handle.show({ studyUid, patient })   uncovers the window. patient: one line of text saying who it is; the page
//                                        writes it where the toolbar's copy doesn't show it
//     handle.blank(message)              covers the window, at once -> Promise: the blank window has been presented
//     handle.showing, handle.live        whether it is uncovered; whether the window is still this owner's
//
// Patient safety: the window looks after itself. Every CHECK_MS, and when it comes back from anything that stops its
// clock, it looks at its owner: gone, or with another study than the one shown here, it blanks itself. An owner that is
// closed takes the window with it. It also blanks itself before the browser freezes it.
const VERSION = 1;
const CHECK_MS = 200;
const STYLES = new URL("../shell/viewer.css", import.meta.url).href;

const body = document.body;
const make = (className, parent, role) => {
  const el = document.createElement("div");
  el.className = className;
  if (role) el.setAttribute("role", role);
  if (parent) parent.appendChild(el);
  return el;
};

const content = make("surface-content");
const toolbar = make("surface-toolbar", content);
const patientLine = make("surface-patient", content);
const area = make("surface-area", content);
const tools = make("surface-tools", area);
const container = make("viewport-grid", area);
const cover = make("surface-cover", null, "status");

let owner = null; // { window, document, lease, handle, unlisten }
let shown = null; // { studyUid, patient } while the window is meant to be uncovered
let frozen = false;
let coverShown = Promise.resolve(); // the last covering has been presented

// Through the style object: it holds whatever the stylesheet says, also before that has loaded.
function setCovered(covered) {
  content.style.setProperty("display", covered ? "none" : "flex", "important");
  cover.style.setProperty("display", covered ? "flex" : "none", "important");
}

// A menu or a dialog of a pane is beside the content, and is the patient's too.
function dropRest() {
  for (const el of [...body.children]) if (el !== content && el !== cover) el.remove();
}

function blank(message) {
  if (shown) coverShown = presented();
  shown = null;
  patientLine.textContent = "";
  cover.textContent = message;
  setCovered(true);
  dropRest();
}

function empty(message) {
  blank(message);
  for (const el of [toolbar, tools, container]) el.replaceChildren();
}

// Two frames: the first one draws what was changed, the second comes after it is on the screen. A hidden window shows
// nothing.
function presented() {
  if (document.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    document.addEventListener("visibilitychange", () => resolve(), { once: true });
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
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

// The toolbar's copy has the patient's details. Where it doesn't show them, or cuts the name short, this page does.
function namePatient() {
  const copy = toolbar.querySelector("#patient-info-meta");
  const name = copy && copy.querySelector('[data-meta="name"] .meta-value');
  const cut = !!name && name.scrollWidth > name.clientWidth;
  const named = !!copy && copy.textContent.trim() !== "" && copy.getClientRects().length > 0 && !cut;
  patientLine.hidden = named;
  const text = named || !shown ? "" : shown.patient;
  if (patientLine.textContent !== text) patientLine.textContent = text;
}

function check() {
  const state = ownerState();
  if (state === "none") {
    // Whoever opened this window (by its name) was closed before it took it, maybe while this page was loading still.
    if (!window.opener && window.name) window.close();
  } else if (state === "closed") {
    empty("The viewer was closed.");
    window.close();
  } else if (state === "gone") {
    if (shown || container.childElementCount) empty("Waiting for the viewer...");
  } else if (state === "other") blank("Loading the next study...");
  else if (shown) namePatient();
}

function adopt(ownerWindow, lease) {
  if (owner) owner.unlisten();
  const listened = ownerWindow;
  const onLeave = () => empty("Waiting for the viewer...");
  listened.addEventListener("pagehide", onLeave);
  const mine = () => !!owner && owner.handle === handle;
  const handle = {
    toolbar,
    tools,
    container,
    get live() {
      return mine();
    },
    get showing() {
      return mine() && !!shown && !frozen;
    },
    show({ studyUid, patient }) {
      if (!mine()) throw new Error("this window has another owner");
      if (!studyUid || lease.studyUid !== studyUid) throw new Error("the owner shows another study");
      if (!String(patient || "").trim()) throw new Error("a window has to say which patient it shows");
      shown = { studyUid, patient: String(patient) };
      setCovered(frozen);
      namePatient();
    },
    blank(message = "") {
      if (!mine()) return Promise.resolve();
      blank(message);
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
        listened.removeEventListener("pagehide", onLeave);
      } catch {
        // another origin now, and its listeners are gone with the page
      }
    },
  };
  empty("Loading...");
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

// The whole page is the viewer's: its styles are for what is in a .dv-viewer element, here the body.
document.documentElement.style.height = "100%";
body.style.margin = "0";
body.classList.add("dv-viewer", "surface-page");
cover.textContent = "Waiting for the viewer...";
setCovered(true);
body.replaceChildren(content, cover);
const link = document.createElement("link");
link.rel = "stylesheet";
// Only with the styles: panes are laid out by them.
link.onload = () => {
  window.DVSurface = Object.freeze({ version: VERSION, adopt });
};
link.onerror = () => {
  cover.textContent = "The viewer's styles could not be loaded.";
};
link.href = STYLES;
document.head.appendChild(link);
