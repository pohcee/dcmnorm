// The host's extensions on the page: DV.viewerExtensions, which the viewer's scripts ask. Registered before they load
// (src/shell/load.js); they go on without it (node tests). mount() (src/index.js) opens it with options.extensions,
// starts them once the study is open, and closes it first of all when the viewer closes.
//
// What they add and when one is switched off is the registry's (registry.js), what they ask the viewer is view.js's.
// Here is what is drawn of it: from the registry's lists, whole, so what is gone from them goes from the page. Texts
// and a command's `when` are asked again on what the viewer knows to change them, and once a second.
import { viewerConfig } from "../config/apply.js";
import { keyOfEvent } from "../config/schema.js";
import { createRegistry } from "./registry.js";
import { createView, placeIn } from "./view.js";

const DV = (globalThis.DV = globalThis.DV || {});

const EVERY_MS = 1000;
const MAX_TEXT = 200; // of a badge or a line on an image
const SIZE_STEP = 16; // px, an arrow key on a panel's grip
const STEPS = {
  top: { ArrowUp: -1, ArrowDown: 1 },
  left: { ArrowLeft: -1, ArrowRight: 1 },
  right: { ArrowLeft: 1, ArrowRight: -1 },
};
const MIN_SIZE = 120;
const CORNER = { tl: "top-left", tr: "top-right", bl: "bottom-left", br: "bottom-right" };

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

function make(doc, tag, className, text) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// `texts` in a box of their own in `parent`, before `before`; no box without one. Touched only when they change.
function setTexts(parent, className, texts, before = null) {
  let box = [...parent.children].find((el) => el.classList.contains(className));
  const said = texts.filter(Boolean).map((text) => text.slice(0, MAX_TEXT));
  if (!said.length) return void (box && box.remove());
  const there = box ? [...box.children].map((el) => el.textContent) : [];
  if (there.length === said.length && said.every((text, i) => there[i] === text)) return;
  if (!box) {
    box = make(parent.ownerDocument, "div", className);
    parent.insertBefore(box, before);
  }
  box.replaceChildren(...said.map((text) => make(parent.ownerDocument, "span", "", text)));
}

// ---- commands ----

const keyOf = (command) => {
  const bound = [...session.registry.keys].find(([, other]) => other === command);
  return bound ? viewerConfig.keyText(bound[0]) : "";
};

function run(command) {
  const mine = session;
  if (!mine) return;
  mine.registry.run(command).then(() => session === mine && refresh());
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
        } else button.append(make(document, "span", "", command.title));
        button.addEventListener("click", () => run(command));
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
  grip.setAttribute("aria-label", "Size of the panel");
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
    el.append(make(document, "div", "dv-panel-title", item.title));
    // A shadow root: neither the viewer's styles nor the page's reach what the extension puts there, and its own don't
    // get out. Open, so that the viewer sees which keys are typed in a field of it.
    const body = el.appendChild(make(document, "div", "dv-panel-body"));
    const place = body.attachShadow({ mode: "open" }).appendChild(make(document, "div"));
    const panel = { el, box, mounted: false };
    session.panels.set(item, panel);
    box.lastElementChild.before(el);
    sizeBox(box);
    const { ok } = session.registry.call(item, `panel "${item.id}"`, () => item.mount(place));
    if (!session) return; // it closed the viewer
    panel.mounted = ok;
  }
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
    setTexts(row, "dv-ext-badges", texts, row.querySelector(".study-panel-modality"));
    const entry = DV.studyStore.getEntry(uid);
    for (const thumb of $panel[0].querySelectorAll(".thumb-item")) {
      const shown = entry && entry.seriesList[Number(thumb.dataset.index)];
      const ref = shown && { study: uid, series: shown.seriesInstanceUID };
      const said = ref ? series.map((item) => registry.text(item, ref)) : [];
      setTexts(thumb.querySelector(".thumb-bottom-info"), "dv-ext-badges", said);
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
  const texts = { tl: [], tr: [], bl: [], br: [] };
  const badges = [];
  if (place) {
    const pane = DV.viewportGrid ? DV.viewportGrid.controllers.indexOf(controller) : -1;
    if (pane < 0) return;
    const ref = { pane, ...place };
    for (const item of registry.list("badge")) if (item.target === "pane") badges.push(registry.text(item, ref));
    for (const item of registry.list("overlay")) {
      texts[crowded(controller, item.corner) ? "tl" : item.corner].push(registry.text(item, ref));
    }
  }
  for (const [id, name] of Object.entries(CORNER)) {
    const corner = root.querySelector(`.viewport-hud-${name}`);
    if (id === "tl") setTexts(corner, "dv-ext-badges", badges, corner.querySelector(":scope > .dv-ext-lines"));
    setTexts(corner, "dv-ext-lines", texts[id]);
  }
}

const clearLines = (controller) => {
  for (const el of controller.$root[0].querySelectorAll(".dv-ext-lines, .dv-ext-badges")) el.remove();
};

// ---- together ----

function refresh() {
  const mine = session;
  if (!mine || !mine.started) return;
  const steps = [paintToolbar, paintPanels, paintBadges];
  const panes = DV.viewportGrid ? DV.viewportGrid.controllers : [];
  for (const step of [...steps, ...panes.map((controller) => () => paintLines(controller))]) {
    if (session !== mine) return; // an extension's code closed the viewer
    safely(step);
  }
}

// Not at once: what asks for it may be in the middle of something.
function paint() {
  const mine = session;
  if (!mine || !mine.started || mine.painting) return;
  mine.painting = setTimeout(() => {
    mine.painting = null;
    if (session === mine) refresh();
  }, 0);
}

function switchedOff(id, what, error) {
  console.error(`[viewer] extension "${id}" is switched off: ${what}:`, error);
  safely(() => {
    const label = DV.byId("extensions-status");
    const names = [...session.off, id];
    session.off = names;
    label.textContent = `Switched off: ${names.join(", ")}`;
    label.title = `${label.title ? `${label.title}\n` : ""}${id}: ${what}: ${why(error)}`;
    label.hidden = false;
  });
}

// The dialog with the objections. -> Promise<boolean>: go on.
function askReader(mine, moment, objections) {
  const modal = DV.byId("extension-ask-modal");
  const go = DV.byId("extension-ask-go");
  DV.byId("extension-ask-title").textContent = moment === "close" ? "Close the viewer?" : "Leave this study?";
  go.textContent = moment === "close" ? "Close anyway" : "Leave anyway";
  DV.byId("extension-ask-list").replaceChildren(
    ...objections.map(({ extension, reason }) =>
      make(document, "li", "", `${extension}: ${(reason || "asks to stay.").slice(0, 1000)}`),
    ),
  );
  return new Promise((resolve) => {
    let answer = false;
    const onGo = () => {
      answer = true;
      DV.$(modal).modal("hide");
    };
    go.addEventListener("click", onGo);
    DV.$(modal).one("hidden.bs.modal", () => {
      go.removeEventListener("click", onGo);
      mine.dismiss = null;
      resolve(answer);
    });
    DV.$(modal).one("shown.bs.modal", () => DV.byId("extension-ask-stay").focus());
    mine.dismiss = onGo;
    DV.$(modal).modal("show");
  });
}

const api = {
  /** A session's extensions; nothing of them runs before start(). */
  open(extensions) {
    api.close();
    const mine = {
      given: extensions,
      started: false,
      places: new WeakMap(), // controller -> what its pane says it shows
      panels: new Map(), // item -> { el, box, mounted }
      buttons: new Map(), // item -> its button
      badges: false, // there are some in the series list
      off: [], // the ids of those switched off
      question: null, // Promise<boolean> while the reader is asked
      dismiss: null,
      painting: null,
      timer: null,
      unfollow: [],
    };
    const ours = (fn) => (...args) => session === mine && fn(...args);
    mine.registry = createRegistry({
      view: createView({ DV, placeOf: (controller) => mine.places.get(controller) || null }),
      viewerKey: (key) => viewerConfig.commandOf(key),
      warn,
      onFail: ours(switchedOff),
      onChange: ours(paint),
      onRemove: ours((item) => item.kind === "panel" && safely(() => removePanel(item))),
    });
    session = mine;
  },

  /** Once the study is open. Never throws, never waits. */
  start() {
    const mine = session;
    if (!mine || mine.started) return;
    const { given } = mine;
    mine.given = null;
    if (given === undefined || given === null) return;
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
  },

  paint,

  /** The pane says it shows something else (or nothing): its lines are never those of another image. */
  paneShows(controller, anything) {
    const mine = session;
    if (!mine || (!mine.started && !mine.given)) return;
    safely(() => {
      const place = anything ? placeIn(DV, controller) : null;
      const was = mine.places.get(controller);
      const same = !!place && !!was && ["study", "series", "sop", "frame"].every((name) => place[name] === was[name]);
      if (place) mine.places.set(controller, place);
      else mine.places.delete(controller);
      if (same || !mine.started) return;
      clearLines(controller);
      // After the viewer's own code that is running, and before anything is drawn.
      if (place) queueMicrotask(() => session === mine && safely(() => paintLines(controller)));
    });
  },

  /** -> whether a pressed key is an extension's command's. */
  key(event) {
    if (!session || !session.started) return false;
    if (session.dismiss) return true; // the question is on the screen
    const command = session.registry.keys.get(keyOfEvent(event));
    if (!command) return false;
    event.preventDefault();
    if (!event.repeat) run(command);
    return true;
  },

  /** The entries for a pane's menu (src/viewer/viewport-context-menu.js). */
  menuItems() {
    if (!session || !session.started) return [];
    const { registry } = session;
    return registry.list("menu").map(({ command }) => ({
      type: "item",
      id: `ext:${command.key}`,
      label: command.title,
      icon: command.icon,
      key: keyOf(command),
      disabled: !registry.enabled(command),
      action: { extension: command },
    }));
  },

  run,

  /** Whether an extension wants to be asked before "close" or "change-study". */
  asks: (moment) => !!session && session.registry.asks(moment),

  /**
   * Asks them, and the reader when one objects. -> Promise<boolean>: go on. One question at a time: a second call has
   * the first one's answer. A failure of the dialog keeps nobody here.
   */
  before(moment) {
    const mine = session;
    if (!mine) return Promise.resolve(true);
    mine.question =
      mine.question ||
      (async () => {
        try {
          const objections = await mine.registry.ask(moment);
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
    safely(() => mine.dismiss && mine.dismiss());
    safely(() => mine.registry.close());
    session = null;
  },
};

DV.viewerExtensions = api;
export { api as viewerExtensions };
