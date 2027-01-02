// Records how someone uses the viewer, for the people who design it: which control or key, when, in which pane, with how much scrolling
// and mouse travel (docs/viewer.md "How a reader uses the viewer"). Nothing of the patient, and no text: a control is named by its id in
// the viewer's markup, a key by the command it is, and a key that is no command isn't recorded at all. It never sends anything.
// Registers DV.createUseRecording for src/viewer/viewer-main.js.
//
//   createUseRecording({ DV, grid, version, live, say, onChange }) -> { start(), stop() -> file | null, state(), menu(), chosen(action), configChanged(), close() }
//     file     { type: "dcmnorm-use-recording", version: 1, viewer, events: [{ ms, kind, ... }], summary }, ms since the start
//     kinds    "key" command | "control" control | "tool" tool | "layout" layout | "pane" pane | "scroll" pane, steps, lasted | "drag" pane, tool, px,
//              lasted | "travel" px, outsidePx, lasted | "step" step (of a reading protocol, null: none) | "away" and "back" (another tab or window)
import { summaryOf } from "./summary.js";

export const TYPE = "dcmnorm-use-recording";
const MOST = 50000; // events: some hours
const LOOK_MS = 250;
const PAUSE_MS = 400; // wheel steps nearer than this are one scroll
const TRAVEL_MS = 5000;

const DV = (globalThis.DV = globalThis.DV || {});

const isName = (name) => /^[a-z][a-z0-9_-]{0,48}$/i.test(name) && !/\d{4}|\d[-_]\d/.test(name); // a part of a UID is no name
/** What a control is called: its id, or the nearest one that it is in and its own class. Never its text, which may name a patient. */
export function controlOf(target, root) {
  const el = target.closest("button, a, input, select, textarea, summary, label, [role=button], [role=menuitem], [role=tab], [role=option], [role=checkbox], [draggable=true]");
  if (!el || (root && !root.contains(el))) return null;
  if (el.id && isName(el.id)) return el.id;
  const own = [...el.classList].find((name) => isName(name) && !/^(btn|dropdown|active|open|disabled|form|input|fa|glyphicon|ui|sr)(-|$)/.test(name)) || el.localName;
  let around = el.parentElement;
  while (around && around !== root && !(around.id && isName(around.id))) around = around.parentElement;
  return around && around.id && around !== root ? `${around.id}/${own}` : own;
}

export function createUseRecording({ grid, version, live, say, onChange = () => {}, now = () => performance.now() }) {
  const { t } = globalThis.DVI18n;
  let run = null;
  const isOn = () => !!DV.viewerConfig && DV.viewerConfig.allowed("recordUse");
  const sign = () => DV.byId("use-recording-status");

  const ms = () => Math.round(now() - run.began);
  const put = (kind, more = {}, at = ms()) => {
    if (run.events.length < MOST) run.events.push({ ms: at, kind, ...more });
  };
  const paneOf = (target) => grid.controllers.findIndex((c) => c.$root && c.$root[0] && c.$root[0].contains(target));
  const isOurs = (event) => {
    const target = DV.eventElement(event);
    if (!target) return null;
    const inPage = target.ownerDocument === document;
    return (inPage && DV.root && !DV.root.contains(target)) || (sign() && sign().contains(target)) ? null : target;
  };

  function endScroll() {
    const { scroll } = run;
    run.scroll = null;
    if (scroll) put("scroll", { pane: scroll.pane, steps: scroll.steps, lasted: scroll.to - scroll.from }, scroll.from);
  }
  function endTravel() {
    const { travel } = run;
    run.travel = null;
    if (travel && travel.px >= 1) put("travel", { px: Math.round(travel.px), outsidePx: Math.round(travel.outsidePx), lasted: travel.to - travel.from }, travel.from);
  }

  const handlers = {
    keydown(event) {
      // Anywhere on the page, as the viewer takes its keys.
      const target = DV.eventElement(event);
      if (!target || event.repeat || DV.isField(target)) return;
      const id = DV.viewerConfig.commandFor(event) || (DV.reading && DV.reading.isRunning() ? DV.viewerConfig.readingCommand(event) : null);
      if (id) put("key", { command: id });
    },
    click(event) {
      const target = isOurs(event);
      const name = target && controlOf(target, target.ownerDocument === document ? DV.root : null);
      if (name) put("control", { control: name });
    },
    wheel(event) {
      const target = isOurs(event);
      const pane = target ? paneOf(target) : -1;
      const way = Math.sign(event.deltaY);
      if (pane < 0 || !way) return;
      const at = ms();
      if (run.scroll && (run.scroll.pane !== pane || Math.sign(run.scroll.steps) !== way || at - run.scroll.to > PAUSE_MS)) endScroll();
      run.scroll ||= { pane, steps: 0, from: at, to: at };
      Object.assign(run.scroll, { steps: run.scroll.steps + way, to: at });
    },
    pointerdown(event) {
      const target = isOurs(event);
      const pane = target ? paneOf(target) : -1;
      run.drag = pane < 0 ? null : { pane, tool: String(grid.controllers[pane].viewerToolMode), from: ms(), px: 0 };
    },
    pointermove(event) {
      const target = isOurs(event);
      if (!target) return void (run.at = null);
      const at = { x: event.screenX, y: event.screenY };
      const px = run.at ? Math.hypot(at.x - run.at.x, at.y - run.at.y) : 0;
      run.at = at;
      const time = ms();
      if (run.travel && time - run.travel.from > TRAVEL_MS) endTravel();
      run.travel ||= { from: time, to: time, px: 0, outsidePx: 0 };
      run.travel.px += px;
      run.travel.to = time;
      if (paneOf(target) < 0) run.travel.outsidePx += px;
      if (run.drag) run.drag.px += px;
    },
    pointerup() {
      const { drag } = run;
      run.drag = null;
      if (drag && drag.px > 4) put("drag", { pane: drag.pane, tool: drag.tool, px: Math.round(drag.px), lasted: ms() - drag.from }, drag.from);
    },
    visibilitychange(event) {
      if (event.target === document) put(document.hidden ? "away" : "back");
    },
  };
  const KINDS = Object.keys(handlers);
  // An error here must not reach the reader's work.
  const heard = (event) => {
    if (!run) return;
    try {
      handlers[event.type](event);
    } catch (error) {
      console.warn("[use recording]", error && error.message ? error.message : error);
    }
  };
  function listen() {
    // A window that another viewer has now is theirs.
    const own = new Set(grid.documents);
    for (const doc of run.documents) {
      if (own.has(doc)) continue;
      run.documents.delete(doc);
      for (const kind of KINDS) doc.removeEventListener(kind, heard, { capture: true });
    }
    for (const doc of grid.documents) {
      if (run.documents.has(doc)) continue;
      run.documents.add(doc);
      for (const kind of KINDS) doc.addEventListener(kind, heard, { capture: true, passive: true });
    }
  }

  // What changes however it was done.
  function look() {
    if (!live()) return;
    listen();
    if (run.scroll && ms() - run.scroll.to > PAUSE_MS) endScroll();
    const active = grid.activeController;
    const reading = DV.reading && DV.reading.state();
    const held = { layout: grid.layout, pane: grid.activeIndex, tool: active ? String(active.viewerToolMode) : "", step: reading && reading.step ? reading.step.index : null };
    for (const [kind, value] of Object.entries(held)) {
      if (run.held[kind] === value) continue;
      if (kind === "step") {
        endScroll();
        endTravel();
      }
      if (run.held[kind] !== undefined || kind === "tool" || (kind === "step" && value !== null)) put(kind, { [kind]: value });
      run.held[kind] = value;
    }
  }

  function paint() {
    const el = sign();
    if (!el) return;
    el.hidden = !run;
    if (!run) return void el.replaceChildren();
    const dot = document.createElement("span");
    dot.className = "reading-recording";
    const text = document.createElement("span");
    text.textContent = t("Your use is recorded");
    text.title = t("Which controls and keys you use and when. Nothing of the patient, and nothing is sent.");
    const stop = document.createElement("button");
    Object.assign(stop, { type: "button", className: "btn btn-default btn-xs", textContent: t("Stop") });
    stop.addEventListener("click", () => stopped());
    el.replaceChildren(dot, text, stop);
  }

  function start({ isOwn = false } = {}) {
    if (!isOn() || !live()) return false;
    if (run) return true;
    run = { began: now(), events: [], documents: new Set(), held: {}, scroll: null, travel: null, drag: null, at: null, isOwn };
    look();
    run.timer = setInterval(look, LOOK_MS);
    paint();
    onChange({ recording: true, file: null });
    return true;
  }

  // Who started it gets the file: the page with the event, the reader as a download.
  function stopped() {
    if (!run) return null;
    look();
    endScroll();
    endTravel();
    clearInterval(run.timer);
    for (const doc of run.documents) for (const kind of KINDS) doc.removeEventListener(kind, heard, { capture: true });
    const events = run.events.sort((a, b) => a.ms - b.ms);
    const file = { type: TYPE, version: 1, viewer: version, events, summary: summaryOf(events, ms()) };
    const { isOwn } = run;
    run = null;
    paint();
    if (isOwn) {
      globalThis.DVHangingFiles.download({ name: "viewer-use.json", bytes: JSON.stringify(file, null, 1), type: "application/json" });
      say(t("Saved: {name}", { name: "viewer-use.json" }));
    }
    onChange({ recording: false, file });
    return file;
  }

  return {
    start: () => start(),
    stop: () => stopped(),
    state: () => ({ recording: !!run, ms: run ? ms() : 0, events: run ? run.events.length : 0 }),
    menu: () => (isOn() ? [{ label: run ? t("Stop recording my use") : t("Record how I use the viewer..."), action: "use-recording", checked: !!run }] : []),
    chosen: () => void (run ? stopped() : start({ isOwn: true })),
    configChanged() {
      if (run && !isOn()) stopped();
    },
    close: () => void stopped(),
  };
}

DV.createUseRecording = createUseRecording;
