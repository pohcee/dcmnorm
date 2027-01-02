// The reading protocols of the open study: what session.reading is (src/index.js), and what the reader sees of it: the steps in the
// bottom bar, the sidebar's Guide, the lines of the protocol menu, the keys. Registers DV.createReading for src/viewer/viewer-main.js.
//
//   createReading({ grid, layoutState, hanging, savedStates, host, keep, live, say, onChange }) -> { list, start, next, previous, goTo, resume, stop,
//     state, record, import, export, toSkill, remove, menu(), chosen(action, id), command(id), layoutChanged(), close() }
import { createAutoplay } from "./autoplay.js";
import { createPlayer } from "./player.js";
import { createScreen } from "./screen.js";
import { createRecorder, idOf, protocolFrom } from "./recorder.js";
import { read, validate } from "./page.js";
import { createReadingStore } from "./store.js";
import { toSkill } from "./skill.js";
import { BUILTIN } from "./builtin.js";
import { openEditor, openManager } from "./dialogs.js";

const DV = (globalThis.DV = globalThis.DV || {});
const { t } = globalThis.DVI18n;
const NEXT = "reading-next-step";
const PREVIOUS = "reading-previous-step";
const TAB = "reading";

const make = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};
const button = (text, title, run, className = "btn btn-default btn-xs") => {
  const el = make("button", className, text);
  el.type = "button";
  if (title) el.title = title;
  el.addEventListener("click", run);
  return el;
};

const isDraft = ({ review }) => !!review && review.status === "draft";

/** What the reader is told of a step that is left out. */
const skippedText = (reason, protocol) => {
  const said = { time: () => t("this is no scan over time"), prior: () => t("there is no prior study"), outlines: () => t("nothing is outlined") }[reason];
  const mark = protocol && protocol.marks && protocol.marks[reason];
  return said ? said() : t("{what} is not outlined", { what: (mark && mark.label) || reason });
};
const measureText = (type) => ({
  length: () => t("Measure a length"), angle: () => t("Measure an angle"), cobb: () => t("Measure a Cobb angle"), ellipse: () => t("Draw an ellipse"), rect: () => t("Draw a rectangle"),
  freehand: () => t("Draw an outline"), polygon: () => t("Draw a polygon"), arrow: () => t("Draw an arrow"), text: () => t("Write a note"), count: () => t("Count"),
}[type] || (() => t("Measure")))();

// A browser may refuse the page any storage.
function localStorageOf() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

const TAKES_OVER = ["pointerdown", "wheel", "keydown"];

export function createReading({ grid, layoutState, hanging, savedStates, host = null, keep: kept, live, say, onChange = () => {} }) {
  const store = createReadingStore({ host, storage: localStorageOf(), keep: kept, validate });
  const isOn = () => !DV.viewerConfig || DV.viewerConfig.allowed("reading");
  const study = () => hanging.entry && hanging.entry.studyInstanceUID;
  const screen = createScreen({ DV, grid, layoutState, hanging, savedStates, live });
  const player = createPlayer({ screen, onChange: (state) => changed(state) });
  const autoplay = createAutoplay({ player, sweep: (step, ms, isOn) => screen.sweep(step, player.marks(), ms, isOn), onChange: () => player.state() && changed(player.state()) });
  let running = null; // the protocol that runs
  let recording = null; // { recorder, name }
  let isClosed = false;

  const all = () => [...store.list().map((one) => ({ ...one, scope: "personal" })), ...BUILTIN.map((protocol) => ({ id: protocol.id, protocol, scope: "builtin" }))];
  const find = (id) => {
    const found = all().find((one) => one.id === id);
    if (!found) throw new RangeError(`there is no reading protocol "${id}"`);
    return found;
  };

  function fits({ match = {} }) {
    const { entry, summary } = hanging;
    if (!entry || !summary) return false;
    const { overTime, ...rules } = match;
    if (overTime && !entry.seriesList.some((series) => DV.timeScanOf(entry, series))) return false;
    if (!Object.values(rules).some((words) => words.length)) return !!overTime;
    return DV.protocolCandidates(summary, [{ id: "one", name: "one", enabled: true, match: rules, layout: "1x1", panes: [{}] }]).matching.some((one) => one.id === "one");
  }
  const list = () => (isOn() ? all().map(({ id, version, scope, protocol }) => ({
    id, ...(version !== undefined ? { version } : {}), name: protocol.name, scope, fits: fits(protocol), status: protocol.review ? protocol.review.status : null, steps: protocol.steps.length,
  })) : []);

  // ---- running one ----

  async function start(given, options = {}) {
    if (!isOn()) return false;
    if (!study()) throw new Error("no study is open");
    if (recording) throw new Error("a reading protocol is being recorded");
    const protocol = typeof given === "string" ? structuredClone(find(given).protocol) : read(given);
    player.stop();
    running = protocol;
    if (options.autoplay) autoplay.start();
    const isRunning = await player.start(protocol, options);
    if (running && running !== protocol) return false; // another one was started meanwhile
    if (!isRunning) autoplay.end();
    if (!isRunning && live() && !player.state()) say(t("No step of {name} is for this study.", { name: protocol.name }));
    return isRunning;
  }

  // ---- what the reader sees ----

  const bar = () => DV.byId("reading-status");
  const guide = () => DV.byId("sidebar-pane-reading");
  let was = null;

  const withAutoplay = (state) => state && { ...state, autoplay: autoplay.state() };

  // The reader takes over with the first thing they do, but for the protocol's own buttons and its text.
  const own = (target) => [bar(), guide()].some((el) => el && el.contains(target));
  const takesOver = (event) => {
    const target = DV.eventElement(event);
    if (autoplay.state() !== "playing" || !target || own(target)) return;
    if (target.ownerDocument !== document || (DV.root && DV.root.contains(target))) autoplay.pause();
  };
  const heard = new Set(); // documents: the page's, and the viewer's windows on other screens
  const listen = () => {
    for (const doc of grid.documents) {
      if (heard.has(doc)) continue;
      heard.add(doc);
      for (const kind of TAKES_OVER) doc.addEventListener(kind, takesOver, { capture: true, passive: true });
    }
  };

  function changed(given) {
    if (isClosed) return;
    if (autoplay.state()) listen();
    const state = withAutoplay(given);
    const isNew = !was && !!state;
    if (!state) running = null;
    if (isNew) tab(true);
    paintBar(state);
    paintGuide(state);
    if (isNew && state.mode === "learning") globalThis.DVFindingsPanel.showTab(TAB, { remember: false });
    if (isNew && state.mode === "learning" && DV.sidebar) DV.sidebar.show();
    if (!state && was) tab(false);
    was = state;
    onChange(state);
    if (autoplay.state()) autoplay.changed(given);
  }

  // The Guide is a tab only while there is something to guide through.
  function tab(isThere) {
    const panel = globalThis.DVFindingsPanel;
    const el = DV.byId(`sidebar-tab-${TAB}`);
    if (el) el.hidden = !isThere;
    if (isThere) return panel.enableTab(TAB);
    const wasShown = panel.currentTab() === TAB;
    panel.disableTab(TAB);
    if (wasShown) panel.showTab("series", { remember: false });
  }

  function openGuide() {
    globalThis.DVFindingsPanel.showTab(TAB, { remember: false });
    if (DV.sidebar) DV.sidebar.show();
    // There the sidebar is a sheet over the images.
    if (DV.root && (DV.root.classList.contains("dv-phone") || DV.root.classList.contains("dv-touch-narrow"))) DV.PhoneLayout.current().open("dv-series-open");
  }

  const withKey = (title, id) => {
    const key = DV.viewerConfig ? DV.viewerConfig.readingKey(id) : "";
    return key ? `${title} (${key})` : title;
  };
  const isBusy = (state) => state.status === "preparing";
  const atText = ({ step }) => (step ? t("{n} of {count}", { n: step.index + 1, count: step.count }) : "");

  function controls(state) {
    const back = button("\u2039", withKey(t("Previous step"), PREVIOUS), () => void player.previous());
    back.setAttribute("aria-label", t("Previous step"));
    back.disabled = !state.step || state.step.index <= 0;
    const isLast = !!state.step && state.step.index === state.step.count - 1 && state.status !== "pointing";
    const next = button(isLast ? "\u2713" : "\u203a", withKey(isLast ? t("Done") : t("Next step"), NEXT), () => void player.next());
    next.setAttribute("aria-label", isLast ? t("Done") : t("Next step"));
    next.disabled = !state.step;
    return { back, next };
  }

  function playButton(state) {
    const isOn = state.autoplay === "playing";
    const made = button("", isOn ? t("Pause") : t("Play the steps"), () => (isOn ? autoplay.pause() : autoplay.start()));
    made.setAttribute("aria-label", made.title);
    made.append(make("i", `fa ${isOn ? "fa-pause" : "fa-play"}`));
    return made;
  }

  // In the bottom bar, never over an image.
  function paintBar(state) {
    const el = bar();
    if (!el) return;
    el.hidden = !state && !recording;
    if (recording) return void paintRecording(el);
    if (!state) return void el.replaceChildren();
    const { back, next } = controls(state);
    const where = button(atText(state), state.step ? `${state.protocol.name}: ${state.step.title}` : state.protocol.name, openGuide, "reading-at");
    where.setAttribute("aria-live", "polite");
    const parts = [back, where, next];
    if (state.status === "pointing") parts.push(make("span", "reading-note", t("Click on {what} with the crosshair, then Next step", { what: state.mark.label })));
    else if (state.status === "paused" && state.step) parts.push(button(t("Return to step {n}", { n: state.step.index + 1 }), "", () => void player.resume(), "btn btn-primary btn-xs"));
    else if (state.status === "preparing") parts.push(make("span", "reading-note", t("Getting ready")));
    if (state.autoplay) parts.push(playButton(state));
    const stop = button("\u00d7", t("End the reading protocol"), () => player.stop());
    stop.setAttribute("aria-label", t("End the reading protocol"));
    el.replaceChildren(...parts, stop);
  }

  function paintGuide(state) {
    const el = guide();
    if (!el) return;
    if (!state) return void el.replaceChildren();
    const { step, protocol } = state;
    const parts = [make("div", "reading-name", protocol.name)];
    if (protocol.status === "draft") parts.push(make("div", "reading-draft", t("Draft: no radiologist has reviewed it")));
    if (step) {
      const head = make("div", "reading-head");
      const { back, next } = controls(state);
      head.append(make("span", "reading-at", t("Step {n} of {count}", { n: step.index + 1, count: step.count })), back, next, ...(state.autoplay ? [playButton(state)] : []));
      parts.push(head, make("h4", "reading-title", step.title));
      if (step.guide) parts.push(make("p", "reading-say", step.guide.say));
      const todo = [];
      if (state.status === "pointing") todo.push(t("Click on {what} with the crosshair, then Next step", { what: state.mark.label }));
      if (step.ask && step.ask.measure) todo.push(measureText(step.ask.measure));
      if (step.scroll) todo.push(t("Scroll through the scan"));
      if (step.keyImage) todo.push(t("Mark a key image"));
      if (todo.length) {
        const list = make("ul", "reading-todo");
        list.append(...todo.map((text) => make("li", "", text)));
        parts.push(list);
      }
      if (step.facts.range && step.ask) parts.push(make("p", "reading-fact", t("By the outlines it moves {range}.", { range: step.facts.range })));
      if (state.status === "paused") parts.push(button(t("Return to step {n}", { n: step.index + 1 }), "", () => void player.resume(), "btn btn-primary btn-sm"));
      if (step.report && (step.report.findings || step.report.impression)) parts.push(...reportParts(step.report));
      if (step.guide && step.guide.why) parts.push(make("h5", "", t("Why")), make("p", "", step.guide.why));
      if (step.guide && (step.guide.sources || []).length) {
        const sources = make("ul", "reading-sources");
        for (const { title, url } of step.guide.sources) {
          const item = make("li", "");
          if (url) {
            const link = make("a", "", title);
            Object.assign(link, { href: url, target: "_blank", rel: "noopener noreferrer" });
            item.append(link);
          } else item.textContent = title;
          sources.append(item);
        }
        parts.push(make("h5", "", t("Sources")), sources);
      }
    }
    const steps = make("ol", "reading-steps");
    for (const one of state.steps) {
      const item = make("li", one.skipped ? "reading-skipped" : "");
      if (one.skipped) item.append(make("span", "", one.title), make("span", "reading-why", t("Left out: {why}", { why: skippedText(one.skipped, running) })));
      else {
        const go = button(one.title, "", () => void player.goTo(one.id), "reading-go");
        if (step && one.id === step.id) go.setAttribute("aria-current", "step");
        item.append(go);
      }
      steps.append(item);
    }
    parts.push(make("h5", "", t("Steps")), steps);
    const isAway = el.contains(document.activeElement) && document.activeElement.getAttribute("aria-label");
    el.replaceChildren(...parts);
    if (isAway) el.querySelector(`[aria-label="${CSS.escape(isAway)}"]`)?.focus();
  }

  const field = (name) => DV.byId(`dv-report-${name}`);
  const canReport = () => globalThis.DVFindingsPanel.tabs().includes("report") && !!field("findings") && !field("findings").readOnly;
  function reportParts(report) {
    const text = [report.findings, report.impression].filter(Boolean).join("\n");
    const parts = [make("h5", "", t("For the report")), make("p", "reading-report", text)];
    if (canReport()) parts.push(button(t("Add to the report"), t("Adds this text to the Report tab, for you to complete"), () => putReport(report), "btn btn-default btn-sm"));
    return parts;
  }
  // Only when the reader asks: what is in the fields is the reader's.
  function putReport(report) {
    for (const name of ["findings", "impression"]) {
      const el = field(name);
      if (!report[name] || el.value.includes(report[name])) continue;
      el.value = [el.value.trimEnd(), report[name]].filter(Boolean).join("\n");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    globalThis.DVFindingsPanel.showTab("report", { remember: false });
  }

  // ---- recording ----

  function paintRecording(el) {
    const { recorder } = recording;
    const count = recorder.steps().length;
    const dot = make("span", "reading-recording");
    dot.title = t("A reading protocol is being recorded");
    const step = button(t("New step"), t("Keeps what is on the screen now as step {n}", { n: count + 1 }), () => void newStep(), "btn btn-primary btn-xs");
    step.disabled = !recording.isReady; // the outlines are looked through first
    const done = button(t("Finish"), "", () => void finish(), "btn btn-default btn-xs");
    done.disabled = !count;
    const cancel = button("\u00d7", t("Stop without keeping it"), () => endRecording());
    cancel.setAttribute("aria-label", t("Stop without keeping it"));
    el.replaceChildren(dot, make("span", "reading-at", t("Step {n}", { n: count + 1 })), step, done, cancel);
  }

  async function record({ name } = {}) {
    if (!isOn()) throw new Error("reading protocols are switched off");
    if (!study()) throw new Error("no study is open");
    if (recording) throw new Error("a reading protocol is being recorded already");
    player.stop();
    const recorder = createRecorder({ DV, grid, hanging, screen, study: study(), patient: ((hanging.entry.metadata || {}).PatientName) || "", onChange: () => recording && paintBar(null) });
    const mine = (recording = { recorder, name: String(name || "").trim() });
    paintBar(null);
    await recorder.start();
    if (recording !== mine) return null;
    mine.isReady = true;
    paintBar(null);
    return { newStep, finish: (given = {}) => finish({ ...given, quiet: true }), cancel: endRecording };
  }
  function newStep(title) {
    if (!recording) throw new Error("nothing is being recorded");
    const step = recording.recorder.newStep(typeof title === "string" ? title.trim() : "");
    if (!step) say(t("No series on screen to save"));
    return step ? structuredClone(step) : null;
  }
  function endRecording() {
    if (!recording) return;
    recording.recorder.stop();
    recording = null;
    if (!isClosed) paintBar(null);
  }
  // quiet: for the page, which gets the protocol; the reader goes over the steps first, and sees each word that is kept.
  async function finish({ quiet = false } = {}) {
    if (!recording) throw new Error("nothing is being recorded");
    const { recorder, name } = recording;
    const steps = recorder.steps();
    if (!steps.length) throw new Error("there is no step yet");
    const { summary } = hanging;
    const title = name || t("My reading protocol");
    const match = {
      ...(summary.modalities && summary.modalities.length ? { modalities: [...summary.modalities].filter((one) => !["SEG", "RTSTRUCT", "SR", "KO", "PR", "REG", "RTPLAN", "RTDOSE"].includes(one)) } : {}),
      ...(summary.bodyPart || (summary.bodyParts || [])[0] ? { bodyParts: [String(summary.bodyPart || summary.bodyParts[0]).toLowerCase()] } : {}),
      ...(steps.some((step) => (step.needs || []).includes("time")) ? { overTime: true } : {}),
    };
    const protocol = protocolFrom({ id: idOf(title), name: title, match, steps, marks: recorder.marks() });
    endRecording();
    if (quiet) return read(protocol);
    openEditor({ protocol, isNew: true, onSave: (made) => keep(made), say });
    return null;
  }

  // ---- the reader's own ----

  async function keep(protocol, held) {
    const made = held ? await store.update(held.id, protocol, held.version) : await store.create(protocol);
    hanging.renderMenu();
    return made;
  }
  const byId = (id) => structuredClone(find(id).protocol);
  const offStore = store.on(() => hanging.renderMenu());

  function manage() {
    openManager({
      list: () => all().map((one) => ({ ...one, fits: fits(one.protocol) })),
      onStart: (id, mode, autoplay = false) => void start(id, { mode, autoplay }).catch(failed),
      onEdit: (one) => openEditor({ protocol: structuredClone(one.protocol), isNew: one.scope === "builtin", onSave: (made) => keep(made, one.scope === "builtin" ? null : one), say }),
      onRemove: (id) => store.remove(id),
      onImport: async (text) => keep(read(text)),
      onRecord: () => void record().catch(failed),
      toSkill,
      on: store.on,
      say,
    });
  }
  const failed = (error) => {
    console.warn("[reading]", error && error.message ? error.message : error);
    say(t("That did not work. Try again."));
  };

  // The lines of the protocol menu: those that are for this study, first.
  function menu() {
    if (!isOn()) return [];
    const mine = all().filter((one) => fits(one.protocol));
    return [
      { header: t("Read step by step") },
      ...mine.map((one) => ({ label: isDraft(one.protocol) ? `${one.protocol.name} (${t("Draft")})` : one.protocol.name, action: "reading", id: one.id, checked: !!running && running.id === one.protocol.id })),
      { label: t("Reading protocols..."), action: "reading-manage" },
    ];
  }
  function chosen(action, id) {
    if (action === "reading") void start(id).catch(failed);
    else if (action === "reading-manage") manage();
  }

  const loaded = store.load();
  return {
    /** The list has been read, or can't be. */
    ready: () => loaded,
    list,
    start,
    next: player.next,
    previous: player.previous,
    goTo: player.goTo,
    resume: player.resume,
    stop: () => player.stop(),
    state: () => withAutoplay(player.state()),
    autoplay(on) {
      if (!player.state()) return false;
      if (on) autoplay.start();
      else autoplay.pause();
      return true;
    },
    record,
    import: async (given) => (await keep(read(given))).id,
    export: byId,
    remove: async (id) => {
      if (find(id).scope === "builtin") throw new Error("a protocol of the viewer's can't be removed");
      await store.remove(id);
    },
    toSkill: (id) => toSkill(byId(id), { id }),
    menu,
    chosen,
    /** One of the two commands -> whether there was a step to go to. */
    command(id) {
      if (!player.state() || ![NEXT, PREVIOUS].includes(id)) return false;
      void (id === NEXT ? player.next() : player.previous());
      return true;
    },
    isRunning: () => !!player.state(),
    /** The panes may show something else now. */
    layoutChanged() {
      if (was && ["reading", "pointing"].includes(was.status) && screen.isElsewhere()) player.left();
    },
    configChanged() {
      if (!isOn()) {
        player.stop();
        endRecording();
      }
      hanging.renderMenu();
    },
    close() {
      if (recording) endRecording();
      player.stop();
      isClosed = true;
      autoplay.end();
      for (const doc of heard) for (const kind of TAKES_OVER) doc.removeEventListener(kind, takesOver, { capture: true });
      offStore();
      store.close();
      const el = bar();
      if (el) {
        el.hidden = true;
        el.replaceChildren();
      }
    },
  };
}

DV.createReading = createReading;
