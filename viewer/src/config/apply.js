// The host's config on the page: DV.viewerConfig, which the viewer's scripts ask. Registered before they load
// (src/shell/load.js); they go on without it (node tests). mount() (src/index.js) opens it with options.config and
// options.stores, session.configure() changes it, and close() leaves nothing of it behind: with no session every answer
// is what the viewer does by itself.
//
// What changes the markup or its styles is done here; what is drawn by the viewer's parts asks here while drawing, and
// they draw again on onChange.
import {
  COMMAND_IDS,
  COMMAND_TOOL,
  COMMANDS,
  MEASURE_TOOLS,
  PANEL_IDS,
  PATIENT_FIELDS,
  READING_KEYS,
  SEGMENT_TOOLS,
  THEME,
  TOOL_IDS,
  bindKeys,
  keyOfEvent,
  mergeConfig,
  readConfig,
} from "./schema.js";
import { protocolChecks } from "../hanging/checks.js";
import { SETTINGS, putSettings, takeSettings } from "./settings.js";
import { isHostRole, readSet } from "../overlay-rules/check.js";
import { same } from "../overlay-rules/merge.js";
import { fitting, rulesInOrder, setOfList } from "../overlay-rules/resolve.js";
import { OFF, fitLines, imageOf, paintCorners, placeKey, resolve } from "./overlay.js";
import { closeOverlayEditor, openOverlayEditor } from "./overlay-editor.js";
import { overlayStore } from "./overlay-store.js";
import { adaptStores } from "./stores.js";

const DV = (globalThis.DV = globalThis.DV || {});

// Hidden: this attribute, not `hidden` or a display of its own, which the toolbar's code writes as the pane's content
// changes (app/css/viewer.css): OFF, of overlay.js.
// A pane's line that also says something, of a tool that is hidden: there as text, without its menu.
const PLAIN = "data-dv-plain";

// What of the markup is a tool's. A pane's lines are in PANE_LINES.
const TOOL_PARTS = {
  scroll: ["#btn-tool-scroll"],
  window: ["#btn-tool-window-group", "#windowlevel-tool-panel"],
  zoom: ["#btn-tool-zoom-group", "#zoom-tool-panel"],
  pan: ["#btn-tool-pan"],
  rotate: ["#btn-tool-mpr-rotate"],
  crosshair: ["#btn-tool-crosshair-group"],
  measure: ["#btn-tool-measure-group", "#measure-tool-panel"],
  ...Object.fromEntries(MEASURE_TOOLS.map((name) => [`measure-${name}`, [`[data-measure-tool="${name}"]`]])),
  segment: ["#btn-tool-segment-group", "#segment-tool-panel"],
  navigate: ["#btn-nav-group"],
  cine: ["#multiframe-controls"],
  transform: ["#btn-transform-select"],
  mpr: ["#btn-mpr-select", "#mpr-tool-panel"],
  link: ["#btn-link-select", "#link-tool-panel"],
  metadata: ["li:has(> #btn-show-metadata)"],
  settings: ["li:has(> #btn-settings-export)", "li:has(> #btn-settings-import)"],
  histogram: ["li:has(> #btn-tool-histogram)"],
  "save-image": ["#btn-save-image"],
  "save-image-dicom": ["#btn-save-image-dicom"],
  "save-movie": ["#btn-save-movie"],
  layout: ["#btn-layout-select"],
  protocol: ["#btn-protocol-select"],
};
// A pane's lines that open the menu of these tools, and say what the pane is or warn of something: the link group, the
// fused series and whether it is aligned, the window, the zoom. The others (the study's date, the registration, the display
// notes, the orientation) are no tool's.
const PANE_LINES = {
  ".hud-link": ["link"],
  ".hud-fusion": ["fusion"],
  ".fusion-colorbar": ["fusion"],
  ".hud-cad": ["cad"],
  ".hud-windowlevel": ["window"],
  ".hud-zoom": ["zoom", "pan", "transform"],
};

// The entries of the pane's menus (src/viewer/viewport-context-menu.js) by tool: a tool's own id is its entry's too.
const ENTRIES = [
  [/^(window-level|auto-wl|wl-.*)$/, "window"],
  [/^(zoom-options|zoom-fit.*|zoom-pdf-.*|zoom-native-.*|zoom-true-size|zoom-linked)$/, "zoom"],
  [/^(zoom-transform|rotate-(cw|ccw|180)|flip-.|reset-transform)$/, "transform"],
  [/^nav-mpr$/, "mpr"],
  [/^nav-cine$/, "cine"],
  [/^tiles-/, "tiles"],
  [/^(link-.*|wl-linked|zoom-linked)$/, "link"],
  [/^fusion-/, "fusion"],
  [/^cad-/, "cad"],
];

// The element whose text or title names a key, and the command it is the key of.
const KEY_HINTS = [
  ["#btn-nav-series-prev", "previous-series"],
  ["#btn-nav-series-next", "next-series"],
  ["#btn-nav-instance-prev", "previous-instance"],
  ["#btn-nav-instance-next", "next-instance"],
  ["#btn-nav-slide-prev", "previous-slide"],
  ["#btn-nav-slide-next", "next-slide"],
  ["#btn-tool-scroll", "tool-scroll"],
  ["#btn-tool-window", "tool-window"],
  ["#btn-tool-zoom", "tool-zoom"],
  ["#btn-tool-pan", "tool-pan"],
  ["#btn-tool-crosshair", "tool-crosshair"],
  ["#btn-tool-mpr", "volume-3d"],
  ["#btn-mpr-3d", "volume-3d"],
  ...MEASURE_TOOLS.map((name) => [`[data-measure-tool="${name}"]`, `measure-${name}`]),
  ["#btn-tool-segment", "segment-brush"],
];
const ARROWS = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
const shownKey = (key) => key.replace(/Arrow(Up|Down|Left|Right)/, (name) => ARROWS[name]);

// The modes of ViewportController.viewerToolMode by tool.
const modeOf = (tool) => (tool === "rotate" ? "mpr-rotate" : tool === "segment" ? `segment-${SEGMENT_TOOLS.find((name) => !toolOff(`segment-${name}`)) || "brush"}` : tool);
const toolOfMode = (mode) => (mode === "mpr-rotate" ? "rotate" : mode);

let root = null; // the viewer's element, while there is a session
let config = {};
let binding = bindKeys();
let stores = null;
let overlays = null; // overlay-store.js: the rules of the text on the images
let studyRoles = {}; // the host's words for studies of the patient that is open: { [studyUid]: [words] }
let overlayListeners = new Set();
let dateFormat = null; // the format there was before the session
let formatSet = false; // the config has set another since
let opening = false; // configure() is open()'s: the config the viewer is mounted with
let listeners = new Set();
// The tool an extension has given the left button (session.tools.use): { extension, mode, label, keep }. What is drawn with it is that
// extension's, with its label, and it can be used where the config hides the viewer's own measuring tools.
let pen = null;
const isSegmentMode = (mode) => String(mode).startsWith("segment-");
let drawnFor = false; // an extension has annotations of its own in this session: the reader can delete them
let titles = new Map(); // element -> { title: the viewer's own, wrote: the one with the config's key }

const warn = (text) => console.warn(`[viewer] ${text}`);
const isObject = (value) => !!value && typeof value === "object";
const why = (error) => (error && error.message ? error.message : error);

function commandOfEvent(event) {
  const pressed = keyOfEvent(event);
  if (!pressed) return null;
  let id = binding.commands.get(pressed);
  let shift = false;
  if (!id && /^Shift\+[^+]+$/.test(pressed) && !COMMAND_IDS.some((c) => COMMANDS[c].includes(pressed))) {
    id = binding.commands.get(pressed.slice("Shift+".length));
    // Shift means nothing to a step's command, and Shift+N is the other one's.
    if (Object.hasOwn(READING_KEYS, id)) id = undefined;
    shift = !!id;
  }
  return !id || commandOff(id) ? null : { id, pressed, shift };
}

const ONLY_GIVEN = ["editOrgOverlays", "recordUse"]; // off unless the host says so
const allowed = (name) => (ONLY_GIVEN.includes(name) ? !!(config.allow && config.allow[name]) : !(config.allow && config.allow[name] === false));
const panelOff = (id) =>
  !!(config.panels && config.panels.hide && config.panels.hide.includes(id)) || (id === "report" && !allowed("save"));
const hides = (id) => !!(config.tools && config.tools.hide && config.tools.hide.includes(id));

function toolOff(id) {
  if (hides(id)) return true;
  if (id === "save-image") return !allowed("exportImage");
  if (id === "save-movie") return !allowed("exportMovie");
  if (id === "save-image-dicom") return !allowed("save");
  if (id === "measure") return !allowed("measure") || MEASURE_TOOLS.every((name) => hides(`measure-${name}`));
  if (id.startsWith("measure-")) return !allowed("measure") || hides("measure");
  if (id === "segment") return !allowed("segment") || SEGMENT_TOOLS.every((name) => hides(`segment-${name}`));
  if (id.startsWith("segment-")) return !allowed("segment") || hides("segment");
  return false;
}

// What the viewer's code knows a command by: the key that was pressed if it is one of its own, else its first.
function keyEvent(id, pressed, shift, done) {
  const known = COMMANDS[id].includes(pressed) ? pressed : COMMANDS[id][0] || id; // one without a key of its own: its name
  const key = known.replace(/^Shift\+/, "");
  return { key, shiftKey: shift || known !== key, preventDefault: done };
}

const commandOff = (id) =>
  id === "delete-measurement" && drawnFor && allowed("measure") ? false : id === "key-image" ? !allowed("keyImages") : !!COMMAND_TOOL[id] && toolOff(COMMAND_TOOL[id]);

// ---- the markup ----

function setOff(selector, off) {
  for (const el of root.querySelectorAll(selector)) el.toggleAttribute(OFF, off);
}

function paintHidden() {
  for (const id of TOOL_IDS) for (const selector of TOOL_PARTS[id] || []) setOff(selector, toolOff(id));
  setOff("li:has(> #btn-overlay-rules)", !allowed("editOverlays"));
  setOff("#btn-info-select", toolOff("metadata") && toolOff("histogram"));
  for (const id of PANEL_IDS) {
    if (id === "findings") continue; // in the list above the series
    const part = id === "documents" ? "#btn-documents" : `#sidebar-tab-${id}, #sidebar-pane-${id}`;
    setOff(part, panelOff(id) && !(id === "series" && !panelOff("findings")));
  }
  // Without the series there is still the open study's list of findings and documents.
  root.querySelector(".viewer-shell").classList.toggle("no-series", panelOff("series"));
  setOff("#findings-measurements", panelOff("findings"));
  // The sidebar has a place in the row only for what is left in it.
  const none = ["series", "findings", "segments", "report"].every((id) => panelOff(id) || (id !== "findings" && root.querySelector(`#sidebar-tab-${id}`).hidden));
  setOff(".viewer-card-series", none);
  root.querySelector(".viewer-shell").classList.toggle("no-sidebar", none);
  setOff("#dv-save-group", !allowed("save")); // what was downloaded and where it belongs (#dv-save-note) stays
  setOff("#key-images-strip", !allowed("keyImages") || panelOff("findings"));
}

function paintKeys() {
  for (const [selector, id] of KEY_HINTS) {
    const [was] = COMMANDS[id];
    const key = binding.keys[id][0];
    for (const el of root.querySelectorAll(selector)) {
      // The title without the config's key: the one there is, when the viewer wrote it since.
      const now = el.getAttribute("title") || "";
      const last = titles.get(el);
      const title = last && last.wrote === now ? last.title : now;
      const own = `(${shownKey(was)}`;
      const at = title.indexOf(own);
      if (at >= 0) {
        // "(W)", or "(S; ...)" with more in the brackets.
        const rest = title.slice(at + own.length);
        const more = rest.startsWith(")") ? "" : rest.replace(/^; /, "");
        const said = key ? `(${shownKey(key)}${rest}` : more ? `(${more}` : rest.slice(1);
        const wrote = `${key || more ? title.slice(0, at) : title.slice(0, at).trimEnd()}${said}`;
        el.setAttribute("title", wrote);
        titles.set(el, { title, wrote });
      }
      const kbd = el.querySelector("kbd");
      if (kbd) {
        kbd.textContent = key ? shownKey(key) : "";
        kbd.toggleAttribute(OFF, !key);
      }
    }
  }
}

function paintTheme({ theme } = config, element = root) {
  for (const [token, [variable]] of Object.entries(THEME)) {
    const value = theme && theme[token];
    if (value) element.style.setProperty(variable, value);
    else element.style.removeProperty(variable);
  }
}

// Text that can't be told from what it is on (the patient's name, above all): the colours at fault are left out of
// `read`, with a line for each, so what there was before stands.
const PIXEL_APART = 8; // of 255, in the channel that differs most
function refuseUnseen(before, read) {
  if (!isObject(read.theme)) return [];
  const problems = [];
  const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d");
  const probe = root.appendChild(document.createElement("i"));
  const pixel = (...tokens) => {
    context.clearRect(0, 0, 1, 1);
    for (const token of tokens) {
      probe.style.color = `var(${THEME[token][0]})`;
      context.fillStyle = getComputedStyle(probe).color;
      context.fillRect(0, 0, 1, 1);
    }
    return context.getImageData(0, 0, 1, 1).data;
  };
  const unseen = (text, on) => {
    const [a, b] = [pixel(on), pixel(on, text)];
    return a.every((value, i) => Math.abs(value - b[i]) < PIXEL_APART);
  };
  const refuse = (token, reason) => {
    problems.push(`config.theme.${token}: ${JSON.stringify(read.theme[token])} ${reason}`);
    delete read.theme[token];
    paintTheme(mergeConfig(before, read));
  };
  paintTheme(mergeConfig(before, read));
  // What comes back for a refused colour can be unseen on another one: until nothing more is refused.
  let refused;
  do {
    refused = problems.length;
    for (const text of ["text", "textMuted"]) {
      for (const on of ["bar", "background", "card"]) {
        if (!unseen(text, on)) continue;
        if (Object.hasOwn(read.theme, text)) refuse(text, `can't be seen on ${on}`);
        if (unseen(text, on) && Object.hasOwn(read.theme, on)) refuse(on, `hides ${text}`);
      }
    }
  } while (problems.length > refused);
  probe.remove();
  return problems;
}

function paint() {
  paintHidden();
  paintKeys();
  paintTheme();
  if (DV.toolbarOverflow) DV.toolbarOverflow.layout(); // what is hidden gives room, and the font has its own widths
  if (globalThis.DVBranding) globalThis.DVBranding.refresh(root);
}

// ---- the panes ----

const date = (value) => (globalThis.DVDateFormat ? globalThis.DVDateFormat.format(value) : value);
const name = (value) => (value && typeof value === "object" ? value.Alphabetic || "" : String(value || ""));
// Of the study, as the patient's bar has it.
const TEXTS = {
  patientName: (m) => name(m.PatientName).replace(/\^/g, " ").trim(),
  patientId: (m) => m.PatientID,
  patientBirthDate: (m) => date(m.PatientBirthDate),
  studyDate: (m) => date(m.StudyDate),
  studyDescription: (m) => m.StudyDescription,
  accession: (m) => m.AccessionNumber,
};
const textsOf = (metadata) => Object.fromEntries(Object.entries(TEXTS).map(([id, of]) => [id, metadata ? String(of(metadata) || "") : ""]));

// The rules that count: those of the config go before the stores', scope by scope.
let given = { of: undefined, sets: {} }; // config.overlay by scope
function givenSets() {
  if (given.of !== config.overlay) given = { of: config.overlay, sets: config.overlay ? setsOf(config.overlay) : {} };
  return given.sets;
}
const overlaySets = () => (overlays ? overlays.sets() : givenSets());
function setsOf(overlay) {
  const set = Array.isArray(overlay) ? setOfList(overlay) : overlay;
  const of = (scope) => set.rules.filter((rule) => (rule.scope || "org") === scope);
  const more = set.defaults === false ? { defaults: false } : {};
  const [org, personal] = [of("org"), of("personal")];
  return {
    ...(org.length || set.defaults === false ? { org: { version: 1, ...more, rules: org } } : {}),
    ...(personal.length ? { personal: { version: 1, rules: personal } } : {}),
  };
}
const words = { get t() { return globalThis.DVI18n.t; }, date };
const shownBy = (controller) =>
  imageOf(
    controller,
    { ...(DV.viewportGrid ? DV.viewportGrid.studiesBeside() : {}), marks: studyRoles },
    textsOf(controller && controller.studyEntry && controller.studyEntry.metadata),
  );
const repaintText = () => root && DV.viewportGrid && DV.viewportGrid.refreshStudyText();
function overlaysChanged(event) {
  repaintText();
  for (const listener of [...overlayListeners]) {
    try {
      listener(structuredClone(event));
    } catch (error) {
      console.error("[viewer] a listener of the session threw", error);
    }
  }
}
function rolesFrom(given) {
  if (given === undefined || given === null) return {};
  if (typeof given !== "object" || Array.isArray(given)) return void warn("studyRoles: must be { [studyUid]: word or words }") || {};
  const roles = Object.entries(given).map(([uid, said]) => {
    const list = [].concat(said);
    const right = list.filter(isHostRole);
    if (right.length < list.length) warn("studyRoles: a word has at most 40 characters and is none of the viewer's own (current, prior, sameDay, later, undated)");
    return [uid, right];
  });
  return Object.fromEntries(roles.filter(([, right]) => right.length));
}

const painted = new WeakMap(); // a pane's controller -> its placeKey when its text was made
function paintOverlay(controller) {
  const pane = controller.$root[0];
  painted.set(controller, placeKey(controller));
  const sets = overlaySets();
  if (!sets.org && !sets.personal) return paintCorners(pane, null);
  const image = shownBy(controller);
  return paintCorners(pane, image && resolve(sets, image, words), image && image.view);
}

// ---- what the scripts ask ----

const api = {
  /** Starts a session's config and stores; -> the plugins of the stores, for DcmnormViewer.start. */
  open(element, { config: given, stores: givenStores, studyRoles: roles } = {}) {
    api.close();
    root = element;
    // Of the element, which stays when its markup is made anew.
    root.addEventListener("click", (event) => {
      if (!event.target.closest || !event.target.closest("#btn-overlay-rules")) return;
      event.preventDefault();
      api.overlays.edit();
    });
    studyRoles = rolesFrom(roles);
    const format = globalThis.DVDateFormat;
    dateFormat = format ? format.get() : null;
    let plugins = {};
    try {
      stores = adaptStores(givenStores, storeDeps());
      plugins = stores.plugins;
      stores.problems.forEach(warn);
    } catch (error) {
      warn(`stores can't be read: ${why(error)}`);
    }
    overlays = overlayStore({ host: stores && stores.overlays, storage: api.storage, given: givenSets, allowed, warn, onChange: overlaysChanged });
    opening = true;
    try {
      api.configure(given);
    } finally {
      opening = false;
    }
    return plugins;
  },

  /** Changes the config: only what `partial` names. Never throws; what can't be used is named on the console. */
  configure(partial) {
    if (!root) return;
    try {
      const { config: read, problems } = readConfig(partial, { supports: (prop, value) => CSS.supports(prop, value) });
      // The language is the mounted viewer's (src/shell/language.js): what it has drawn stays as it is.
      for (const name of ["language", "messages"]) {
        if (opening || !(name in read)) continue;
        problems.push(`config.${name}: is read when the viewer is mounted; close it and mount it again for another`);
        delete read[name];
      }
      problems.push(...refuseUnseen(config, read));
      problems.forEach(warn);
      config = mergeConfig(config, read);
      binding = bindKeys(config.shortcuts);
      binding.problems.forEach((text) => warn(`config.${text}`));
      config = { ...config, shortcuts: binding.shortcuts };
    } catch (error) {
      warn(`config can't be read: ${why(error)}`);
    }
    api.repaint(true);
  },

  /** Puts the config on the markup again: the study's parts have been made, or changed theirs. */
  paint() {
    if (!root) return;
    try {
      paint();
    } catch (error) {
      warn(`the config could not be applied: ${why(error)}`);
    }
  },

  /** The markup is another one, as new: a study is opened in place of another. */
  renew() {
    closeOverlayEditor();
    titles = new Map();
    api.paint();
  },

  /** The same, and the viewer's parts draw again what they show by it. `changed`: the config did, not a preference. */
  repaint(changed = false) {
    if (!root) return;
    if (globalThis.DVDateFormat && (config.dateFormat || formatSet)) {
      globalThis.DVDateFormat.set(config.dateFormat || dateFormat);
      formatSet = !!config.dateFormat;
    }
    api.paint();
    for (const listener of [...listeners]) {
      try {
        listener(changed);
      } catch (error) {
        warn(`the config could not be applied: ${why(error)}`);
      }
    }
  },

  close() {
    closeOverlayEditor();
    if (stores) stores.close();
    if (overlays) overlays.close();
    overlays = null;
    overlayListeners = new Set();
    studyRoles = {};
    if (dateFormat && globalThis.DVDateFormat) globalThis.DVDateFormat.set(dateFormat);
    root = stores = dateFormat = pen = null;
    drawnFor = false;
    formatSet = false;
    config = {};
    binding = bindKeys();
    listeners = new Set();
    titles = new Map();
  },

  onChange(listener) {
    const mine = listeners;
    mine.add(listener);
    return () => mine.delete(listener);
  },

  allowed,
  toolOff,
  panelOff,

  /** The tab the sidebar opens with, of those there can be; null: the one the reader used last. */
  openPanel(there) {
    const ids = (config.panels && config.panels.open) || [];
    return ids.find((id) => there.includes(id) && !panelOff(id)) || null;
  },

  /** Where the viewer keeps the reader's own settings: the host's preferences, else this browser. */
  storage: () => (stores && stores.preferences) || globalThis.localStorage,

  /** The reader's settings that go to another computer (settings.js), once the host's are there. */
  async settings() {
    const [mine, storage, rules] = [stores, api.storage(), overlays];
    if (mine && mine.preferences) await mine.preferences.ready();
    if (rules && !rules.isLoaded("personal")) await rules.reload();
    if (stores !== mine) throw new Error("the viewer is closed"); // another reader's may be there now
    if (rules && !rules.isLoaded("personal")) throw new Error("the rules of the text on the images are not there yet, or can't be read");
    const { overlays: _, ...taken } = takeSettings(storage);
    const own = rules && rules.own("personal");
    return own ? { ...taken, overlays: structuredClone(own) } : taken;
  },
  /**
   * Takes them over, on the screen too -> Promise of { used, unused, rules }: names; rules: { problems, changed, isOff } of the text on the
   * images: what is wrong with some, how many are new or others now, and whether the viewer's own text went off with them.
   */
  async putSettings(given) {
    const { overlays: rules, ...others } = isObject(given) ? given : {};
    const done = putSettings(api.storage(), others);
    if (rules !== undefined) {
      const { set, problems } = readSet(rules);
      const was = overlays.own("personal") || { rules: [] };
      const kept = set && (await overlays.save("personal", set, null, { insist: true }).catch((error) => {
        if (error && error.code === "not-valid") problems.push(why(error)); // too many with those there are, say
        warn(`the rules of the text on the images were not saved: ${why(error)}`);
      }));
      (kept ? done.used : done.unused).push("overlays");
      const before = new Map(was.rules.map((rule) => [rule.id, rule]));
      done.rules = {
        problems,
        changed: kept ? kept.rules.filter((rule) => !same(rule, before.get(rule.id))).length : 0,
        isOff: !!kept && kept.defaults === false && was.defaults !== false,
      };
      if (!root) return done;
    }
    if (done.used.length) api.repaint();
    return done;
  },
  /** What is wrong with a protocol that a file has: texts, none when it can be used. */
  protocolErrors: (protocol) => protocolChecks(DV.hangingRules).validate(protocol).errors,

  /** The notice: the host's, "" for none, undefined to leave it to the branding. */
  notice: () => (config.notice === undefined ? undefined : config.notice || ""),

  patientFields: () => config.patientBar || PATIENT_FIELDS,

  /** The modality's windows: [{ label, center, width }], or null for the viewer's own. */
  windowPresets(modality) {
    const list = config.windowPresets && config.windowPresets[String(modality || "").toUpperCase()];
    return list ? list.map(({ name: label, center, width }) => ({ label, center, width })) : null;
  },

  /** The viewerToolMode a drag with `button` (1 middle, 2 right) has; null for none of its own. */
  mouseMode(button) {
    const mouse = (config.tools && config.tools.mouse) || {};
    const tool = button === 1 ? mouse.middle : button === 2 ? mouse.right : null;
    return tool && !toolOff(tool) ? modeOf(tool) : null;
  },

  /** "scroll" or "zoom" when the wheel always does that, else null. */
  wheel() {
    const tool = config.tools && config.tools.mouse && config.tools.mouse.wheel;
    return tool && !toolOff(tool) ? tool : null;
  },

  /** The left button's tool by the config, or null. */
  defaultTool: () => (config.tools && config.tools.mouse && config.tools.mouse.left) || null,

  modeOff: (mode) => !(pen && pen.mode === mode && allowed(isSegmentMode(mode) ? "segment" : "measure")) && toolOff(toolOfMode(mode)),

  /** The extension's tool (above) or null, and setting it. */
  pen: () => pen,
  setPen(given) {
    pen = given;
    if (given) drawnFor = true;
  },
  /** Whose a new drawing of type `type` is, and its label; null: the reader's own. Of a tool for segments its mode: the others keep the label. */
  penFor: (type) => (pen && (pen.mode === `measure-${type}` || (isSegmentMode(type) && isSegmentMode(pen.mode))) ? pen : null),
  /** An extension has annotations of its own: the key that deletes one works, whatever tools the config hides. */
  drawsForExtension: () => void (drawnFor = true),

  /**
   * The mode a pane starts with and goes back to: the left button's tool, else `own`, the viewer's own choice, else the
   * first one the pane can use. `can(mode)`: whether it can.
   */
  defaultMode(own, can, last) {
    const left = config.tools && config.tools.mouse && config.tools.mouse.left;
    const wanted = pen ? pen.mode : left === "measure" ? `measure-${last || "length"}` : left && modeOf(left);
    const there = [wanted, own, "pan", "zoom", "window"].find((mode) => mode && !api.modeOff(mode) && can(mode));
    return there || "browse";
  },

  /**
   * What a pressed key stands for: an event with the key its command has by default, which is what the viewer's code
   * knows it by; null when it is no command's.
   */
  command(event) {
    const found = commandOfEvent(event);
    return found && keyEvent(found.id, found.pressed, found.shift, () => event.preventDefault());
  },

  /** The command that a pressed key is, by name; null: none, or one that is switched off. */
  commandFor: (event) => (commandOfEvent(event) || { id: null }).id,

  /** The same for a command by its name; null when it is switched off. `done` is called once it has done something. */
  eventOf: (id, done) => (commandOff(id) ? null : keyEvent(id, null, false, done)),

  /** The command with the key `key` ("Shift+N"), or null. */
  commandOf: (key) => binding.commands.get(key) || null,

  /** The command that a pressed key is while a reading protocol runs, where nothing else has that key; null: none. */
  readingCommand(event) {
    const pressed = keyOfEvent(event);
    if (!pressed || binding.commands.has(pressed)) return null;
    return Object.keys(READING_KEYS).find((id) => !Object.hasOwn(binding.shortcuts, id) && READING_KEYS[id] === pressed) || null;
  },
  /** The key of one of the two, as it is shown; "" for none. */
  readingKey(id) {
    const key = Object.hasOwn(binding.shortcuts, id) ? binding.shortcuts[id] : binding.commands.has(READING_KEYS[id]) ? "" : READING_KEYS[id];
    return key ? shownKey(key) : "";
  },

  /** A key as it is shown: "↑" for "ArrowUp". */
  keyText: (key) => shownKey(key),

  /** Whether a save of measurements writes a measurement report too; undefined: unless the host has its own reporting. */
  measurementReport: () => config.measurementReport,

  /** Whether marks of CAD reports are on before the reader says anything. */
  cadMarks: () => !!config.cadMarks,

  /** Whether overlay planes are on before the reader says anything. */
  overlayPlanes: () => config.overlayPlanes !== false,

  /** Whether the viewer looks for a newer version of itself, and says so. */
  updates: () => config.updates !== false,

  /** What the host says of segments: { labels, overlap, encoding, shown }. */
  segmentation: () => config.segmentation || {},

  /** The key to show where the viewer's own is `key` ("W"): "" when its command has none. */
  keyFor(key) {
    const id = COMMAND_IDS.find((c) => COMMANDS[c].includes(key));
    if (!id) return key;
    const keys = binding.keys[id];
    return keys.includes(key) ? key : keys.length ? shownKey(keys[0]) : "";
  },

  /** The entries of a pane's menu without those of hidden features, each with its key. */
  menuItems(items) {
    const entryOff = (id) => {
      if (id === "key-image") return !allowed("keyImages");
      if (id === "registration-save") return !allowed("registrationStore") || !allowed("save");
      const tools = ENTRIES.filter(([pattern]) => pattern.test(id)).map(([, tool]) => tool);
      if (TOOL_IDS.includes(id)) tools.push(id);
      return tools.some(toolOff);
    };
    const out = [];
    for (const item of items) {
      if (item.type === "separator") {
        if (out.length && out[out.length - 1].type !== "separator") out.push(item);
      } else if (item.type === "submenu") {
        const inner = entryOff(item.id) ? [] : api.menuItems(item.items || []);
        if (inner.length || (!entryOff(item.id) && !(item.items || []).length)) out.push({ ...item, items: inner });
      } else if (!entryOff(item.id)) out.push(item.key ? { ...item, key: api.keyFor(item.key) } : item);
    }
    while (out.length && out[out.length - 1].type === "separator") out.pop();
    return out;
  },

  /** The root element of a window on another screen. Its toolbar copies the page's, its panes are painted as the page's. */
  paintWindow(element) {
    paintTheme(config, element);
  },

  /** One pane's own elements. */
  paintPane(controller) {
    const pane = controller.$root[0];
    if (!root || !pane) return;
    for (const [selector, tools] of Object.entries(PANE_LINES)) {
      for (const el of pane.querySelectorAll(selector)) api.paintLine(el, tools.every(toolOff));
    }
    for (const el of pane.querySelectorAll(".hud-key")) el.toggleAttribute(OFF, !allowed("keyImages"));
    paintOverlay(controller);
  },

  /** A pane may show another image, or it in another view. Said at every move: nothing is done for the same one. */
  followView(controller) {
    if (!root || controller.destroyed) return;
    const { org, personal } = overlaySets();
    if (!org && !personal && !controller.$root[0].dataset.dvOverlay) return;
    if (painted.get(controller) === placeKey(controller)) return;
    paintOverlay(controller);
  },

  /** A pane's image area is `height` pixels high now. */
  paneResized: (controller, height) => fitLines(controller.$root[0], height),

  /** The rules of the text on the images, for the session and the editor. */
  overlays: {
    sets: overlaySets,
    /** The kept ones of a scope, or the config's, which can't be changed here. */
    own: (scope) => givenSets()[scope] || (overlays && overlays.own(scope)) || null,
    whyNot: (scope) => (overlays ? overlays.whyNot(scope) : "off"),
    save: (...args) => overlays.save(...args),
    reload: () => overlays && overlays.reload(),
    /** Those that count, in order: [{ rule, scope }]. */
    get: () => structuredClone(rulesInOrder(overlaySets())),
    /** What `sets` (those that count) make of a pane -> { image, corners, fits: [{ rule, scope }] }, or null when it shows no study. */
    of(controller, sets = overlaySets()) {
      const image = shownBy(controller);
      return image && { image, corners: resolve(sets, image, words), fits: fitting(sets, image) };
    },
    /** Shows the editor -> whether it did. */
    edit() {
      const grid = DV.viewportGrid;
      if (!root || !grid || !grid.activeController || !allowed("editOverlays")) return false;
      openOverlayEditor({ overlays: api.overlays, controller: grid.activeController, words, onChange: api.onChange });
      return true;
    },
    /** For a host: which rule gave each corner of a pane (its number; the active one without), and what the study is. */
    explain(pane) {
      const grid = DV.viewportGrid;
      const controller = grid && (pane == null || pane === grid.activeIndex ? grid.activeController : grid.controllers[pane]);
      const made = controller && api.overlays.of(controller);
      if (!made) return null;
      const { view, study } = made.image;
      const corners = Object.fromEntries(Object.entries(made.corners).map(([id, { rule, scope }]) => [id, { rule, scope }]));
      return structuredClone({ view, study, corners, fits: made.fits.map(({ rule, scope }) => ({ rule: rule.id, scope })) });
    },
    on(listener) {
      const mine = overlayListeners;
      mine.add(listener);
      return () => mine.delete(listener);
    },
  },

  /** What the host calls the patient's studies; all of them at once. */
  setStudyRoles(roles) {
    studyRoles = rolesFrom(roles);
    repaintText();
  },

  /** A line of a pane that opens a menu: as text, or as a control again. */
  paintLine(el, plain) {
    if (el.hasAttribute(PLAIN) === plain) return;
    el.toggleAttribute(PLAIN, plain);
    el.tabIndex = plain ? -1 : 0;
    if (plain) el.setAttribute("aria-disabled", "true");
    else el.removeAttribute("aria-disabled");
    // The window's and the zoom's titles say what their menu has; the others' are written for what they are.
    if (!el.matches(".hud-value")) return;
    if (plain) titles.set(el, { title: el.title });
    el.title = plain ? "" : (titles.get(el) || {}).title || "";
  },
};

function storeDeps() {
  return {
    warn,
    clean: (list) => globalThis.DVHangingProtocols.cleanList(list),
    builtinIds: (DV.BUILTIN_PROTOCOLS || []).map((p) => p.id),
    allowed,
    memoryRegistrations: () => DV.frCreateMemoryRegistrationStore(),
    sinkStoresRegistrations: () => {
      const sink = DV.DcmnormViewer && DV.DcmnormViewer.sink();
      return !!(sink && sink.capabilities && typeof sink.capabilities.has === "function" && sink.capabilities.has("reg"));
    },
    storeRegistration: (record, instances) => globalThis.DVStudySave.storeRegistration(record, instances),
    onPreferences: () => {
      api.repaint();
      if (overlays) overlays.refresh();
    },
    onUnsaved: () => DV.setStatusText && DV.setStatusText(globalThis.DVI18n.t("Your settings could not be saved. They count until the viewer is closed.")),
  };
}

DV.viewerConfig = api;
export { api as viewerConfig };
