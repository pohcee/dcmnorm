// The host's extensions on the page: DV.viewerExtensions, which the viewer's scripts ask. Registered before they load
// (src/shell/load.js); they go on without it (node tests). mount() (src/index.js) opens it with options.extensions,
// starts them once the study is open, and closes it first of all when the viewer closes.
//
// A session can open one study after another (session.openStudy). The extensions stay, and what they have added; what is
// drawn of it goes with the study (leave()) and is drawn anew once the next one is open (start()): the panels are
// unmounted and mounted again, so that none shows what it had of the study before.
//
// What they add and when one is switched off is the registry's (registry.js), what they ask the viewer is view.js's, and
// texts.js puts their texts on the screen. Here is what is drawn of it: from the registry's lists, whole, so what is
// gone from them goes from the page. Texts and a command's `when` are asked again on what the viewer knows to change
// them, and once a second.
//
// Who listens (session.on) is told once a turn, and only when what they would read is another than it was when they were
// told last: the viewer's scripts say often that something may have changed. That a study is open is told once, of each.
//
// The host listens to the same (the session's own `on`, hear()), with extensions or without, and is given what there is to
// read: first as it is, then whenever it is another, of one study after the other.
import { createPaneControl } from "./pane-control.js";
import { viewerConfig } from "../config/apply.js";
import { keyOfEvent } from "../config/schema.js";
import { createRegistry, OPENED } from "./registry.js";
import { mapCalls } from "./parametric-maps.js";
import { segmentCalls } from "./segmentations.js";
import { clearCorners, cut, make, setBadges, setCorners } from "./texts.js";
import { createView, placeIn, setOf } from "./view.js";
import "../viewer/i18n.js";

const DV = (globalThis.DV = globalThis.DV || {});
const { t, tn } = globalThis.DVI18n;

const EVERY_MS = 1000;
const MAX_REASON = 1000;
// What a control that has the focus does with a key is its own.
const CONTROL_KEYS = /^(Shift\+)?(Enter|Space|Escape|Tab|Home|End|PageUp|PageDown|Arrow\w+)$/;
const CONTROLS = "button, a[href], summary, input, select, textarea, audio, video, [role], [contenteditable]";
const WHOLE = {}; // the passes of the registry's that aren't of one pane
const MENU = {};
const SIZE_STEP = 16; // px, an arrow key on a panel's grip
const STEPS = {
  top: { ArrowUp: -1, ArrowDown: 1 },
  left: { ArrowLeft: -1, ArrowRight: 1 },
  right: { ArrowLeft: 1, ArrowRight: -1 },
};
const MIN_SIZE = 120;

let session = null; // see open()

const warn = (text) => console.warn(`[viewer] ${text}`);
const why = (error) => (error && error.message ? error.message : error);

// The viewer's own part of it fails without taking anything along.
function safely(fn) {
  try {
    return fn();
  } catch (error) {
    warn(`the extensions could not be drawn: ${why(error)}`);
    return undefined;
  }
}

// ---- commands ----

const keyOf = (command) => {
  const bound = [...session.registry.keys].find(([, other]) => other === command);
  return bound ? viewerConfig.keyText(bound[0]) : "";
};

// A command of an extension's by "<the extension's id>/<its own>", as a function that runs it and says whether it can be used now; null: none.
function extensionCommand(key) {
  const command = session && session.registry.list("command").find((one) => one.key === key);
  if (!command) return null;
  return () => {
    if (!isShown(session) || session.dismiss || !session.registry.enabled(command)) return false;
    run(command);
    return true;
  };
}

// from: the window it was asked in. A browser lets only that one open another.
function run(command, from = window) {
  const mine = session;
  if (!mine || !mine.grid) return;
  mine.registry.run(command, from).then(() => session === mine && refresh());
  refresh();
}

function paintToolbar() {
  const bar = DV.byId("extension-tools");
  const list = session.registry.list("toolbar");
  if (list.length !== session.buttons.size || list.some((item) => !session.buttons.has(item))) {
    const groups = new Map();
    session.buttons = new Map(
      list.map((item) => {
        const { command, group } = item;
        const button = make(document, "button", "btn btn-default btn-sm");
        button.type = "button";
        button.dataset.extCommand = command.key;
        if (command.icon) {
          const icon = button.appendChild(make(document, "span", `glyphicon glyphicon-${command.icon}`));
          icon.setAttribute("aria-hidden", "true");
          button.append(" ", make(document, "span", "btn-label", command.title));
        } else button.append(make(document, "span", "dv-ext-label", command.title));
        button.addEventListener("click", () => run(command, DV.clickedWindow || window)); // its copy in another window
        if (!groups.has(group)) groups.set(group, make(document, "div", "btn-group dv-ext-group"));
        groups.get(group).append(button);
        return [item, button];
      }),
    );
    bar.replaceChildren(...groups.values());
  }
  for (const [{ command }, button] of session.buttons) {
    const key = keyOf(command);
    const title = key ? `${command.title} (${key})` : command.title;
    if (button.title !== title) button.title = title;
    const disabled = !session.registry.enabled(command);
    if (button.disabled !== disabled) button.disabled = disabled;
  }
}

// ---- panels ----

function panelBox(side) {
  const box = DV.root.querySelector(`.dv-panels[data-side="${side}"]`);
  if (!box.querySelector(".dv-panel-grip")) box.append(makeGrip(box, side));
  return box;
}

// Between the panels of a side and the images: drawn or moved with the arrow keys, it is how large they are.
function makeGrip(box, side) {
  const grip = make(document, "div", "dv-panel-grip");
  const across = side === "top";
  const size = () => (across ? box.offsetHeight : box.offsetWidth);
  const set = (px) => {
    const card = box.parentElement;
    const most = (across ? card.clientHeight : card.clientWidth) * 0.4;
    const to = Math.round(Math.max(MIN_SIZE, Math.min(px, most)));
    box.style[across ? "height" : "width"] = `${to}px`;
    grip.setAttribute("aria-valuenow", String(to));
  };
  grip.tabIndex = 0;
  grip.setAttribute("role", "separator");
  grip.setAttribute("aria-label", t("Size of the panel"));
  grip.setAttribute("aria-orientation", across ? "horizontal" : "vertical");
  grip.setAttribute("aria-valuemin", String(MIN_SIZE));
  let from = null; // { size, x, y }
  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    from = { size: size(), ...DV.ownPoint(event) };
  });
  grip.addEventListener("pointermove", (event) => {
    if (!from) return;
    const { x, y } = DV.ownPoint(event);
    set(from.size + (across ? y - from.y : (x - from.x) * (side === "right" ? -1 : 1)));
  });
  for (const end of ["pointerup", "pointercancel"]) grip.addEventListener(end, () => (from = null));
  grip.addEventListener("keydown", (event) => {
    const by = STEPS[side][event.key];
    if (!by) return;
    event.preventDefault();
    event.stopPropagation(); // an arrow is a key of the images' too
    set(size() + by * SIZE_STEP);
  });
  return grip;
}

// Once each: the extension draws in it from then on.
function paintPanels() {
  for (const item of session.registry.list("panel")) {
    if (session.panels.has(item)) continue;
    const box = panelBox(item.side);
    const el = make(document, "section", "dv-panel");
    el.setAttribute("aria-label", item.title);
    const title = el.appendChild(make(document, "div", "dv-panel-title"));
    title.append(make(document, "span", "dv-panel-title-text", item.title));
    const panel = { el, box, mounted: false, opener: phoneOpener(el, item.title) };
    // On a phone the panel is a sheet over the whole viewer, opened from the menu (app/css/phone.css): this closes it.
    const close = title.appendChild(make(document, "button", "dv-panel-close", "\u00d7"));
    close.type = "button";
    close.setAttribute("aria-label", t("Close {title}", { title: item.title }));
    close.addEventListener("click", () => openOnPhone(el, false));
    // A shadow root: neither the viewer's styles nor the page's reach what the extension puts there, and its own don't
    // get out. Open, so that the viewer sees which keys are typed in a field of it.
    const body = el.appendChild(make(document, "div", "dv-panel-body"));
    const place = body.attachShadow({ mode: "open" }).appendChild(make(document, "div"));
    session.panels.set(item, panel);
    box.lastElementChild.before(el);
    sizeBox(box);
    const { ok } = session.registry.call(item, `panel "${item.id}"`, () => item.mount(place));
    if (!session) return; // it closed the viewer
    panel.mounted = ok;
  }
}

// The menu's button that opens `el` on a phone (#dv-phone-panels, src/shell/markup.js), or null without that menu.
function phoneOpener(el, title) {
  const list = DV.root.querySelector("#dv-phone-panels");
  if (!list) return null;
  const button = list.appendChild(make(document, "button", "dv-phone-panel-open"));
  button.type = "button";
  const icon = button.appendChild(make(document, "span", "glyphicon glyphicon-modal-window"));
  icon.setAttribute("aria-hidden", "true");
  button.append(make(document, "span", "", title));
  button.addEventListener("click", () => openOnPhone(el, true));
  return button;
}

// A panel open over the viewer on a phone, or not; one at a time.
function openOnPhone(el, open) {
  if (open) for (const other of DV.root.querySelectorAll(".dv-panel[data-dv-phone-open]")) other.removeAttribute("data-dv-phone-open");
  el.toggleAttribute("data-dv-phone-open", open);
}

function sizeBox(box) {
  const there = session ? [...session.panels].filter(([, panel]) => panel.box === box && panel.el.parentNode) : [];
  box.hidden = there.length === 0;
  box.querySelector(".dv-panel-grip").hidden = !there.some(([item]) => item.resizable);
  if (box.hidden) box.style.width = box.style.height = "";
}

function removePanel(item) {
  const panel = session && session.panels.get(item);
  if (!panel) return;
  session.panels.delete(item);
  if (panel.mounted) {
    const failed = (error) => console.error(`[viewer] extension "${item.extension}": unmount of "${item.id}":`, error);
    try {
      Promise.resolve(item.unmount()).catch(failed);
    } catch (error) {
      failed(error);
    }
  }
  panel.el.remove();
  if (panel.opener) panel.opener.remove();
  sizeBox(panel.box);
}

// ---- badges and lines ----

function paintBadges() {
  const { registry } = session;
  const of = (target) => registry.list("badge").filter((item) => item.target === target);
  const [series, study] = [of("series"), of("study")];
  const grid = DV.viewportGrid;
  if (!grid || (!series.length && !study.length && !session.badges)) return;
  session.badges = series.length + study.length > 0;
  for (const [uid, { $panel }] of grid.seriesPanel.panels) {
    const row = $panel[0].querySelector(".study-panel-meta-row");
    const texts = study.map((item) => registry.text(item, { study: uid }));
    setBadges(row, texts, row.querySelector(".study-panel-modality"));
    const entry = DV.studyStore.getEntry(uid);
    for (const thumb of $panel[0].querySelectorAll(".thumb-item, .ol-row")) {
      const shown = entry && entry.seriesList[Number(thumb.dataset.index)];
      const ref = shown && { study: uid, series: shown.seriesInstanceUID, ...setOf(shown) };
      const said = ref ? series.map((item) => registry.text(item, ref)) : [];
      setBadges(thumb.querySelector(".thumb-bottom-info, .ol-badges"), said);
    }
  }
}

// The corners of a slide and of a plane have the viewer's own things in them: there all of it is in the first one.
const crowded = (controller, corner) =>
  !!(controller.selectedSeries && controller.selectedSeries.slide) ||
  (corner === "tr" && !!(controller.mprController && controller.mprController.active));

function paintLines(controller) {
  const { registry } = session;
  const root = controller.$root && controller.$root[0];
  if (!root || controller.destroyed) return;
  const place = session.places.get(controller) || null;
  const said = { tl: { badges: [], lines: [] }, tr: { lines: [] }, bl: { lines: [] }, br: { lines: [] } };
  if (place) {
    const pane = DV.viewportGrid ? DV.viewportGrid.controllers.indexOf(controller) : -1;
    if (pane < 0) return;
    const ref = { pane, ...place };
    const add = (list, text) => text && list.push(text);
    for (const item of registry.list("badge")) {
      if (item.target === "pane") add(said.tl.badges, registry.text(item, ref));
    }
    for (const item of registry.list("overlay")) {
      add(said[crowded(controller, item.corner) ? "tl" : item.corner].lines, registry.text(item, ref));
    }
  }
  setCorners(areaOf(controller), said);
}

// A study is open and its extensions run: there is something to draw on.
const isShown = (mine) => !!mine && mine.started && !!mine.grid;

const areaOf = (controller) => controller.$root[0].querySelector(".viewport-area");

// ---- together ----

function refresh() {
  const mine = session;
  if (!isShown(mine)) return;
  const steps = [paintToolbar, paintPanels, paintBadges];
  const panes = DV.viewportGrid ? DV.viewportGrid.controllers : [];
  mine.registry.pass(WHOLE, () => {
    for (const step of [...steps, ...panes.map((controller) => () => paintLines(controller))]) {
      if (session !== mine) return; // an extension's code closed the viewer
      safely(step);
    }
  });
}

// Not at once: what asks for it may be in the middle of something.
function paint() {
  const mine = session;
  if (!isShown(mine) || mine.painting) return;
  mine.painting = setTimeout(() => {
    mine.painting = null;
    if (session === mine) refresh();
  }, 0);
}

// ---- events ----

const READS = { "annotations-changed": "annotations", "key-images-changed": "keyImages", "segmentations-changed": "segmentations", "active-segment-changed": "activeSegment", "parametric-maps-changed": "parametricMaps", "objects-changed": "objects", "view-changed": "state", "tool-changed": "tool" };
const SEGMENTS = "segmentations-changed"; // told with what was done, `changes`, since it was told last
const reads = (mine, event) => JSON.stringify(mine.view[READS[event]]());

// What the host is given: the view has its study in it, if there is one.
function payload(mine, event) {
  const now = mine.view[READS[event]]();
  if (event === "active-segment-changed") return JSON.stringify(now);
  if (event === SEGMENTS) return JSON.stringify({ study: DV.getStudyUid() || null, segmentations: now, changes: mine.segmentChanges });
  return JSON.stringify(event === "view-changed" ? now : { study: DV.getStudyUid() || null, [READS[event]]: now });
}

// Something may have changed: `event` is told in a turn of its own, when all of it can be read.
function mayHaveChanged(event) {
  const mine = session;
  if (!mine || !mine.grid) return;
  const isHeard = mine.started && mine.registry.hears(event);
  if (isHeard) mine.changed.add(event);
  if (mine.hosts[event].size) mine.hostChanged.add(event);
  else if (!isHeard) {
    if (event === SEGMENTS) mine.segmentChanges = [];
    return;
  }
  mine.telling = mine.telling || setTimeout(tell, 0, mine, mine.grid);
}

function tellHost(mine, grid, event) {
  mine.hostChanged.delete(event);
  const now = payload(mine, event);
  const isDone = event === SEGMENTS && mine.segmentChanges.length > 0; // the same list can be of other pixels
  const is = event === SEGMENTS ? reads(mine, event) : now;
  for (const listener of [...mine.hosts[event]]) {
    if (session !== mine || mine.grid !== grid) return; // a listener closed the viewer, or left the study
    if ((listener.said === is && !isDone) || !mine.hosts[event].has(listener)) continue;
    listener.said = is;
    const failed = (error) => console.error(`[viewer] a listener of "${event}" failed:`, error);
    try {
      Promise.resolve(listener.fn(JSON.parse(now))).catch(failed);
    } catch (error) {
      failed(error);
    }
  }
}

function tell(mine, grid) {
  mine.telling = null;
  for (const event of [...mine.hostChanged]) {
    if (session !== mine || mine.grid !== grid) return;
    safely(() => tellHost(mine, grid, event));
  }
  for (const event of [...mine.changed]) {
    if (session !== mine || mine.grid !== grid) return; // a listener closed the viewer, or left the study
    mine.changed.delete(event); // until then who begins to listen to it is told too (onHear)
    safely(() => {
      const now = reads(mine, event);
      const changes = event === SEGMENTS ? mine.segmentChanges : [];
      if (mine.said.get(event) === now && !changes.length) return;
      mine.said.set(event, now);
      if (event === SEGMENTS) mine.registry.tell(event, { changes: structuredClone(changes) });
      else if (event === "active-segment-changed") mine.registry.tell(event, structuredClone(mine.view.activeSegment()));
      else mine.registry.tell(event);
    });
  }
  mine.segmentChanges = [];
}

// The panels that start() asked for are there by then, and what asked for the study is done with it.
function tellOpened(mine, grid) {
  mine.opening = setTimeout(() => {
    mine.opening = null;
    if (session === mine && mine.grid === grid) safely(() => mine.registry.tell(OPENED, { studyUid: DV.getStudyUid() }));
  }, 0);
}

// Whoever listens to this one, and is to be told only of what is another from now on.
const heardNow = (mine, event) => event in READS && safely(() => mine.said.set(event, reads(mine, event)));

function endEvents(mine) {
  clearTimeout(mine.telling);
  clearTimeout(mine.opening);
  mine.telling = mine.opening = null;
  mine.changed.clear();
  mine.said.clear();
  mine.hostChanged.clear();
  for (const listeners of Object.values(mine.hosts)) for (const listener of listeners) listener.said = null;
  mine.records();
  mine.records = () => {};
  mine.segments();
  mine.segments = () => {};
  mine.segmentChanges = [];
  mine.maps();
  mine.maps = () => {};
  mine.objects();
  mine.objects = () => {};
}

function switchedOff(id, what, error) {
  safely(() => session.view.release(id)); // its tool is the reader's no more
  console.error(`[viewer] extension "${id}" is switched off: ${what}:`, error);
  safely(() => {
    session.off = [...session.off, { id, text: `${id}: ${what}: ${why(error)}` }];
    paintOff(session);
  });
}

function paintOff({ off: [first, ...others] }) {
  const label = DV.byId("extensions-status");
  const id = cut(first.id, 40);
  label.textContent = others.length ? tn("Switched off: {id} and {n} more", "Switched off: {id} and {n} more", others.length, { id }) : t("Switched off: {id}", { id });
  label.title = cut([first, ...others].map(({ text }) => text).join("\n"), 4000);
  label.hidden = false;
}

// `dialog` over what is seen of the viewer. It is in the browser's top layer, whose px are the window's, but for a CSS
// zoom around it.
function cover(dialog) {
  let { left, top, right, bottom } = DV.seenBox();
  if (right - left < 200 || bottom - top < 150) [left, top, right, bottom] = [0, 0, innerWidth, innerHeight];
  const px = { left, top, width: right - left, height: bottom - top };
  Object.assign(dialog.style, { left: "0", width: "100px" });
  const zoom = dialog.getBoundingClientRect().width / 100 || 1;
  for (const [name, value] of Object.entries(px)) dialog.style[name] = `${value / zoom}px`;
}

// While a study is left: nothing of a viewer window takes input (inert), and a line says "Keeping your work...",
// politely. On the viewer's page its root is covered, in a window on another screen its body. Two leavings at once
// share a cover. -> the function that ends this one's part of it.
const covers = new Map(); // root -> { count, made: the elements made inert, line }
function coverRoot(root) {
  let kept = covers.get(root);
  if (!kept) {
    const made = [...root.children].filter((el) => !el.inert);
    for (const el of made) el.inert = true;
    const line = root.ownerDocument.createElement("div");
    line.className = "dv-keeping";
    line.setAttribute("role", "status");
    line.setAttribute("aria-live", "polite");
    Object.assign(line.style, {
      position: root === DV.root ? "absolute" : "fixed", left: "50%", top: "12px", transform: "translateX(-50%)",
      zIndex: "2147483000", padding: "6px 12px", borderRadius: "4px", background: "rgba(20, 20, 20, 0.9)",
      color: "#fff", font: "13px sans-serif",
    });
    root.appendChild(line);
    line.textContent = t("Keeping your work...");
    kept = { count: 0, made, line };
    covers.set(root, kept);
  }
  kept.count += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    kept.count -= 1;
    if (kept.count || covers.get(root) !== kept) return;
    covers.delete(root);
    for (const el of kept.made) el.inert = false;
    kept.line.remove();
  };
}

// The bodies of the viewer's windows on other screens that are open now.
function otherRoots() {
  const windows = typeof DV.surfaceWindows === "function" ? DV.surfaceWindows() : [];
  const roots = [];
  for (const w of windows) {
    try {
      if (w && !w.closed && w.document && w.document.body) roots.push(w.document.body);
    } catch {
      // not ours to touch any more
    }
  }
  return roots;
}

function coverAll(roots) {
  const ends = roots.map(coverRoot);
  return () => ends.forEach((end) => safely(end));
}

// Every viewer window: while the work is kept as a draft.
function keeping() {
  return coverAll([...(DV.root ? [DV.root] : []), ...otherRoots()]);
}

// What of the reader's work isn't saved, as a sentence, or "". lostOnly: only what no draft can keep.
function unsaved(lostOnly) {
  const save = globalThis.DVStudySave;
  return save && typeof save.unsavedText === "function" ? save.unsavedText({ onlyLost: lostOnly }) : "";
}

// The question with the objections. -> Promise<boolean>: go on. In the top layer, so that it's above every dialog, the
// viewer's, an extension's and the host's, and none of them has the keyboard. The focus is on the question and on none
// of its buttons: a key that was meant for something else answers nothing.
function askReader(mine, moment, objections) {
  const dialog = DV.byId("extension-ask");
  const [go, stay] = [DV.byId("extension-ask-go"), DV.byId("extension-ask-stay")];
  DV.byId("extension-ask-title").textContent = moment === "close" ? t("Close the viewer?") : t("Leave this study?");
  go.textContent = moment === "close" ? t("Close anyway") : t("Leave anyway");
  DV.byId("extension-ask-list").replaceChildren(
    ...objections.map(({ extension, reason }) =>
      make(document, "li", "", extension ? `${extension}: ${cut(reason || t("asks to stay."), MAX_REASON)}` : reason),
    ),
  );
  return new Promise((resolve) => {
    const asked = new AbortController();
    const { signal } = asked;
    const finish = (answer) => {
      if (signal.aborted) return;
      asked.abort();
      mine.dismiss = mine.asked = null;
      if (dialog.open) dialog.close();
      resolve(answer);
    };
    go.addEventListener("click", () => finish(true), { signal });
    stay.addEventListener("click", () => finish(false), { signal });
    // Escape. The event comes late: that of the question before finds this one open.
    dialog.addEventListener("close", () => dialog.open || finish(false), { signal });
    dialog.addEventListener("keydown", (event) => event.stopPropagation(), { signal }); // no keys of the images
    for (const moved of ["resize", "scroll"]) {
      window.addEventListener(moved, () => cover(dialog), { signal, capture: true });
    }
    mine.dismiss = () => finish(true);
    mine.asked = moment;
    dialog.showModal();
    cover(dialog);
    dialog.focus();
  });
}

const pageSegments = () => {
  if (!session || !session.grid) throw Object.assign(new Error("no study is open"), { code: "DV_SEG_GRID" });
  return session.view.segments;
};
// What the page asks of the panes, plain values in and out as an extension's; `none` with no study open, and of an error of the viewer's.
const pageView = (none, ask) => {
  if (!session || !session.grid) return none;
  try {
    return ask(session) ?? none;
  } catch (error) {
    warn(`session.view: ${why(error)}`);
    return none;
  }
};
const control = createPaneControl({ DV, gridOf: () => session && session.grid, extensionCommand });
const pageMaps = () => {
  if (!session || !session.grid) throw Object.assign(new Error("no study is open"), { code: "DV_PM_GRID" });
  return session.view.maps;
};

const failedAs = (none) => (error) => {
  warn(`session.view: ${why(error)}`);
  return none;
};

const api = {
  /** A session's extensions; nothing of them runs before start(). */
  open(extensions) {
    api.close();
    const mine = {
      given: extensions,
      started: false,
      grid: null, // the panes of the study that is open
      left: new AbortController(), // aborted when that study is left
      places: new WeakMap(), // controller -> what its pane says it shows
      panels: new Map(), // item -> { el, box, mounted }
      sizes: new Map(), // side -> [width, height] of its panels when the last study was left
      buttons: new Map(), // item -> its button
      badges: false, // there are some in the series list
      off: [], // { id, text } of those switched off
      question: null, // Promise<boolean> while the reader is asked
      dismiss: null,
      askView: null, // { open, capture }: the view's, which answer once the study is left too
      asked: null, // the moment that the question on the screen is about
      painting: null,
      timer: null,
      unfollow: [],
      view: null, // createView's
      changed: new Set(), // the events to look at
      telling: null,
      opening: null, // the timer that says that the study is open
      said: new Map(), // event -> what was to be read when it was told last, or first listened to
      hosts: Object.fromEntries(Object.keys(READS).map((event) => [event, new Set()])), // of { fn, said: what it was told last }
      hostChanged: new Set(), // the events that the host's listeners may have to be told
      followed: false,
      records: () => {}, // ends following the study's measurements
      segmentChanges: [], // what was done to the segmentations and isn't told yet
      segments: () => {}, // ends following them
      maps: () => {}, // and the parametric maps
      objects: () => {}, // and what is on of the study's objects
    };
    // What is asked of a study that is left has no answer any more.
    const ofStudy = async (none, ask) => {
      const { signal } = mine.left;
      let leave;
      const gone = new Promise((resolve) => (leave = () => resolve(none)));
      signal.addEventListener("abort", leave);
      try {
        return await Promise.race([ask(), gone]);
      } finally {
        signal.removeEventListener("abort", leave);
      }
    };
    const view = (mine.view = createView({
      DV,
      placeOf: (controller) => mine.places.get(controller) || null,
      live: () => session === mine && !!mine.grid && DV.viewportGrid === mine.grid,
    }));
    mine.askView = {
      open: (reference, signal, onMissing) => ofStudy(false, () => view.open(reference, signal, onMissing)),
      capture: (pane) => ofStudy(null, () => view.capture(pane)),
    };
    const ours = (fn) => (...args) => session === mine && fn(...args);
    mine.registry = createRegistry({
      view: {
        ...view,
        ...mine.askView,
        render: (reference, options, signal) => ofStudy(null, () => view.render(reference, options, AbortSignal.any([signal, mine.left.signal]))),
      },
      viewerKey: (key) => viewerConfig.commandOf(key),
      warn,
      onFail: ours(switchedOff),
      onLate: (id, what, error) => console.error(`[viewer] extension "${id}", which is off: ${what}:`, error),
      onChange: ours(paint),
      onHear: ours((event) => isShown(mine) && !mine.changed.has(event) && heardNow(mine, event)),
      onRemove: ours((item) => item.kind === "panel" && safely(() => removePanel(item))),
    });
    session = mine;
  },

  /** Once the study is open, the first one and every other. Never throws, never waits. */
  start() {
    const mine = session;
    if (!mine || mine.grid) return;
    const { given } = mine;
    mine.grid = DV.viewportGrid;
    const records = DV.studyStore && DV.studyStore.getMeasurementStore();
    if (records) mine.records = records.onAny(() => mayHaveChanged("annotations-changed"));
    if (DV.segmentations) {
      mine.segments = DV.segmentations.on(({ changes }) => {
        if (!changes.length) return;
        mine.segmentChanges.push(...changes);
        mayHaveChanged(SEGMENTS);
      });
    }
    if (DV.parametricMaps) mine.maps = DV.parametricMaps.on(({ changes }) => changes.length && mayHaveChanged("parametric-maps-changed"));
    if (DV.studyObjects) {
      mine.objects = DV.studyObjects.on(() => {
        mayHaveChanged("objects-changed");
        mayHaveChanged("view-changed"); // it says which segmentations are on
      });
    }
    if (!mine.followed) {
      mine.followed = true;
      // They may be allowed now, or not any more.
      mine.unfollow.push(viewerConfig.onChange(() => mayHaveChanged("key-images-changed")));
    }
    for (const event of Object.keys(READS)) mayHaveChanged(event); // the host is told of each study that is opened
    if (!mine.started && (given === undefined || given === null)) return;
    if (mine.started) {
      // Who began to listen between the two studies.
      for (const event of Object.keys(READS)) {
        if (mine.registry.hears(event)) heardNow(mine, event);
      }
      if (mine.off.length) paintOff(mine);
      safely(() => {
        for (const [side, [width, height]] of mine.sizes) Object.assign(panelBox(side).style, { width, height });
      });
      paint();
      tellOpened(mine, mine.grid);
      return;
    }
    mine.given = null;
    mine.started = true;
    mine.unfollow.push(
      viewerConfig.onChange(() => {
        mine.registry.rebind();
        paint();
      }),
      ...["onMeasurementsChanged", "onKeyImagesChanged"].map((name) => globalThis.DVHooks.add(name, paint)),
    );
    const asked = ["badge", "overlay", "toolbar"]; // what can say something else the next time
    mine.timer = setInterval(() => {
      if (asked.some((kind) => mine.registry.list(kind).length)) refresh();
    }, EVERY_MS);
    mine.registry.start(given);
    paint();
    if (session === mine) tellOpened(mine, mine.grid);
  },

  paint,

  /** What the host can listen to here (session.on). */
  EVENTS: Object.freeze(Object.keys(READS)),

  /**
   * The host listens to one of EVENTS: fn gets what there is to read as soon as a study is open, and each time it is
   * another. -> a function that ends it.
   */
  hear(event, fn) {
    const mine = session;
    if (!mine) return () => {};
    const listener = { fn, said: null };
    mine.hosts[event].add(listener);
    mayHaveChanged(event);
    return () => void mine.hosts[event].delete(listener);
  },

  /** What the panes show, for the page (session.view), as ctx.session.view. */
  view: Object.freeze({
    state: (pane) => pageView(null, ({ view }) => structuredClone(view.state(structuredClone(pane)))),
    open: async (reference, { onMissing, pane } = {}) => {
      if (onMissing !== undefined && typeof onMissing !== "function") throw new TypeError("view.open: onMissing is not a function");
      if (pane !== undefined && !(Number.isInteger(pane) && pane >= 0)) throw new TypeError("view.open: pane is a pane's number");
      if (pane !== undefined && !control.activate(pane)) return false;
      const given = structuredClone(reference);
      const failed = (error) => console.error("[viewer] onMissing of session.view.open failed:", error);
      const told = (parts) => {
        try {
          if (onMissing) Promise.resolve(onMissing(structuredClone(parts))).catch(failed);
        } catch (error) {
          failed(error);
        }
      };
      return (await pageView(false, (mine) => mine.askView.open(given, mine.left.signal, told).catch(failedAs(false)))) === true;
    },
    capture: async (pane) => {
      const given = structuredClone(pane);
      return pageView(null, (mine) => mine.askView.capture(given).catch(failedAs(null)));
    },
  }),

  /** What the reader does with the toolbar and the keys, for the page (session.playback, session.commands). */
  playback: control.playback,
  commands: control.commands,

  /** The segmentations for the page around the viewer (session.segmentations), as ctx.session.segmentations. */
  segmentations: Object.freeze({
    list: () => (session && session.grid ? structuredClone(session.view.segmentations()) : []),
    setVisible: (ref, visible) => void (session && session.view.showSegment(ref, visible)),
    goTo: async (ref) => !!session && session.view.goToSegment(ref),
    ...segmentCalls(async (fn) => fn(pageSegments(), null)),
    setActive: (ref) => pageSegments().setActive(null, ref),
  }),

  /** The parametric maps for the page (session.parametricMaps), as ctx.session.parametricMaps. */
  parametricMaps: Object.freeze({
    list: () => (session && session.grid ? structuredClone(session.view.parametricMaps()) : []),
    ...mapCalls(async (fn) => fn(pageMaps(), null)),
  }),

  /** What the study has beside its images, for the page (session.objects), as ctx.session.objects. */
  objects: Object.freeze({
    list: () => (session && session.grid ? structuredClone(session.view.objects()) : []),
    setShown: async (sop, shown) => !!session && !!session.grid && session.view.showObject(sop, shown),
  }),

  activeSegmentChanged: () => mayHaveChanged("active-segment-changed"),

  /** What the pane shows may be another view now. Said often: it costs nothing while nobody listens. */
  viewMayHaveChanged(controller) {
    viewerConfig.followView(controller);
    if (session && session.grid && controller === session.grid.activeController) mayHaveChanged("view-changed");
  },

  /** Another pane may be the active one, or the layout another. */
  panesMayHaveChanged() {
    mayHaveChanged("view-changed");
    mayHaveChanged("tool-changed");
  },

  /** The left button may have another tool in some pane. */
  toolMayHaveChanged: () => mayHaveChanged("tool-changed"),

  keyImagesMayHaveChanged: () => mayHaveChanged("key-images-changed"),

  /**
   * The study is left for another one: the panels are unmounted, and nothing is said or asked of it any more. The
   * extensions stay on; who listened to its events doesn't any more, but to "study-opened".
   */
  leave() {
    const mine = session;
    if (!mine) return;
    safely(() => mine.dismiss && mine.dismiss());
    for (const { box } of mine.panels.values()) mine.sizes.set(box.dataset.side, [box.style.width, box.style.height]);
    for (const item of [...mine.panels.keys()]) safely(() => removePanel(item));
    clearTimeout(mine.painting);
    endEvents(mine);
    mine.registry.deafen();
    Object.assign(mine, { painting: null, grid: null, places: new WeakMap(), badges: false, buttons: new Map() });
    mine.left.abort();
    mine.left = new AbortController();
  },

  /** A question whether to leave the study is answered by nobody any more: -> its Promise says yes. */
  withdraw() {
    if (session && session.asked === "change-study") session.dismiss();
  },

  /**
   * Objects of a study were replaced or withdrawn: what is said of it goes at once (it may be of them), and every text
   * is asked for again.
   */
  studyReplaced(studyUid, sops) {
    const mine = session;
    if (isShown(mine)) safely(() => {
      DV.eachPane(mine.grid.controllers, "what extensions said of an image", (controller) => {
        const place = mine.places.get(controller);
        if (place && place.study === studyUid) clearCorners(areaOf(controller));
      });
      const record = mine.grid.seriesPanel.panels.get(studyUid);
      if (record) for (const el of record.$panel[0].querySelectorAll(".dv-ext-badges")) el.remove();
    });
    api.studyReread();
  },

  /** A study was read again, or images of it came: everything said of it is asked for again. */
  studyReread() {
    paint();
    mayHaveChanged("annotations-changed");
    mayHaveChanged("view-changed");
  },

  /** The pane says it shows something else (or nothing): its lines are never those of another image. */
  paneShows(controller, anything) {
    viewerConfig.followView(controller);
    const mine = session;
    if (!mine) return;
    safely(() => {
      const place = anything ? placeIn(DV, controller) : null;
      const was = mine.places.get(controller);
      const same = !!place && !!was && ["study", "series", "sop", "frame"].every((name) => place[name] === was[name]) && (place.set && place.set.sop) === (was.set && was.set.sop);
      if (place) mine.places.set(controller, place);
      else mine.places.delete(controller);
      api.viewMayHaveChanged(controller);
      if (same || !isShown(mine)) return;
      clearCorners(areaOf(controller));
      // After the viewer's own code that is running, and before anything is drawn.
      const lines = () => mine.registry.pass(controller, () => paintLines(controller));
      if (place) queueMicrotask(() => session === mine && safely(lines));
    });
  },

  /** -> whether a pressed key is an extension's command's. */
  key(event) {
    if (!isShown(session)) return false;
    if (session.dismiss) return true; // the question is on the screen
    const key = keyOfEvent(event);
    const command = session.registry.keys.get(key);
    if (!command) return false;
    const target = DV.eventElement(event);
    const inControl = target && target.matches && (target.matches(CONTROLS) || target.tabIndex >= 0);
    if (inControl && CONTROL_KEYS.test(key)) return false;
    event.preventDefault();
    const doc = target && (target.ownerDocument || target);
    if (!event.repeat) run(command, (doc && doc.defaultView) || window);
    return true;
  },

  /** The entries for a pane's menu (src/viewer/viewport-context-menu.js). */
  menuItems() {
    if (!isShown(session)) return [];
    const { registry } = session;
    const item = ({ command }) => ({
      type: "item",
      id: `ext:${command.key}`,
      label: command.title,
      icon: command.icon,
      key: keyOf(command),
      disabled: !registry.enabled(command),
      action: { extension: command },
    });
    return registry.pass(MENU, () => registry.list("menu").map(item));
  },

  run,

  /**
   * Whether the reader may have to be asked before "close" or "change-study": there is unsaved work (lostOnly: work that
   * no draft can keep), or an extension that has a say.
   */
  asks: (moment, lostOnly = false) => !!session && (!!unsaved(lostOnly) || (!!session.grid && session.registry.asks(moment))),

  /**
   * asks(moment, lostOnly) once the draft of the reader's work has been written, failed, or not answered within 5 s:
   * whether a draft keeps the work is known only then. -> boolean at once where no work is unsaved, else
   * Promise<boolean>.
   */
  asksOnceDrafted(moment, lostOnly = false) {
    const save = globalThis.DVStudySave;
    if (!lostOnly || !session || !save || typeof save.keepDraft !== "function" || !unsaved(false)) {
      return api.asks(moment, lostOnly);
    }
    const done = keeping();
    return save
      .keepDraft()
      .catch(() => {})
      .then(() => {
        done();
        return api.asks(moment, lostOnly);
      });
  },

  /**
   * From the moment a study is being left until it is, or the reader stays: the viewer's windows on other screens take
   * no input and say "Keeping your work..." (the question is asked on the viewer's page, where it is modal). -> the
   * function that ends it.
   */
  holdWindows: () => coverAll(otherRoots()),

  /** session.save() of the open study; `there`: whether `study` is the one (src/viewer/study-save.js finish). */
  save(there, study) {
    const save = globalThis.DVStudySave;
    return there ? save.finish(study) : save.notOpen();
  },

  /** Whether the page's end, now, would lose the reader's work (session.unsaved()). */
  wouldLose() {
    const save = globalThis.DVStudySave;
    return !!save && typeof save.wouldLose === "function" && save.wouldLose();
  },

  /** What was changed so far is written to the draft now. -> Promise<boolean>, once that is over: it is kept (session.drafted()). */
  async drafted() {
    const save = globalThis.DVStudySave;
    return !save || typeof save.drafted !== "function" || save.drafted();
  },

  /** A mark of the reader's changes so far, for confirmLeave(). */
  edits() {
    const save = globalThis.DVStudySave;
    return save && typeof save.edits === "function" ? save.edits() : 0;
  },

  /**
   * After the reader chose to leave: what they changed since `mark` (edits(), taken as they were asked) is written to
   * the draft first, and where no draft keeps it they are asked again. -> Promise<boolean>: go on.
   */
  async confirmLeave(moment, mark) {
    const save = globalThis.DVStudySave;
    const mine = session;
    if (!mine || !save || typeof save.edits !== "function" || typeof save.keepDraft !== "function") return true;
    while (save.edits() !== mark) {
      mark = save.edits();
      const done = keeping();
      try {
        await save.keepDraft().catch(() => {});
      } finally {
        done();
      }
      if (session !== mine) return true;
      const work = unsaved(true);
      if (!work) continue;
      try {
        if (!(await askReader(mine, moment, [{ reason: work }]))) return false;
      } catch (error) {
        // As before(): a failure of the dialog keeps nobody here.
        warn(`the question before "${moment}" could not be asked again: ${why(error)}`);
      }
    }
    return true;
  },

  /**
   * Asks the extensions, and the reader when one objects or work isn't saved. -> Promise<boolean>: go on. One question at
   * a time: a second call has the first one's answer. A failure of the dialog keeps nobody here.
   */
  before(moment, lostOnly = false) {
    const mine = session;
    if (!mine) return Promise.resolve(true);
    mine.question =
      mine.question ||
      (async () => {
        try {
          const objections = mine.grid ? await mine.registry.ask(moment) : [];
          const work = unsaved(lostOnly); // as it is now: an extension may have saved it
          if (work) objections.unshift({ reason: work });
          return session !== mine || !objections.length || (await askReader(mine, moment, objections));
        } catch (error) {
          warn(`the question before "${moment}" could not be asked: ${why(error)}`);
          return true;
        } finally {
          mine.question = null;
        }
      })();
    return mine.question;
  },

  /** Everything of the extensions goes: the panels by their unmount, then the rest. */
  close() {
    const mine = session;
    if (!mine) return;
    mine.unfollow.forEach((off) => safely(off));
    clearInterval(mine.timer);
    clearTimeout(mine.painting);
    safely(() => endEvents(mine));
    safely(() => mine.dismiss && mine.dismiss());
    safely(() => mine.registry.close());
    mine.left.abort(); // what still waits for an answer has it now
    session = null;
  },
};

DV.viewerExtensions = api;
export { api as viewerExtensions };
