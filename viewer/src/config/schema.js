// What a host's config may hold (docs/viewer-host-contract.md section 9.1) and what is wrong with one. No page is needed:
//   readConfig(given, { supports }) -> { config, problems }   the part of `given` that can be used, and a line for each
//                                      part that can't (an unknown name, a value of the wrong type), which is left out
//   mergeConfig(config, partial)    -> config   both as readConfig gives them: a section's members one by one, a list whole
// `null` for a key, or for a member of one, puts the viewer's own back. Two say something else with it: `notice: null` is
// no notice, and `shortcuts["<command>"]: null` is a command without a key (`shortcuts: null` puts every key back).
//   bindKeys(shortcuts)             -> { keys, commands, shortcuts, problems }   the keys of every command, and the
//                                      command of every key; two commands never share one
//   readKey(text), keyOfEvent(event) -> "Shift+ArrowUp", the one way a key is written; null for what is no key
// The ID lists are the contract's: a new one can be added, renaming or removing one is a major contract change.

import { readSet } from "../overlay-rules/check.js";

const frozen = (list) => Object.freeze(list);

/** The measuring tools, by their own name (src/viewer/measurements.js). Hiding "measure" hides them all. */
export const MEASURE_TOOLS = frozen(["length", "angle", "cobb", "ellipse", "rect", "freehand", "polygon", "arrow", "text", "count"]);

/** The tools that draw segments (src/viewer/segmentation-tools.js). Hiding "segment" hides them all; what is there is still shown. */
export const SEGMENT_TOOLS = frozen(["brush", "eraser", "freehand", "polygon", "grow", "shape"]);

/** What tools.hide takes: the toolbar's tools, as they are there, in the pane's menu and on the keyboard. */
export const TOOL_IDS = frozen([
  "scroll",
  "window",
  "zoom",
  "pan",
  "rotate",
  "crosshair",
  "measure",
  ...MEASURE_TOOLS.map((name) => `measure-${name}`),
  "segment",
  ...SEGMENT_TOOLS.map((name) => `segment-${name}`),
  "segment-range",
  "segment-interpolate",
  "segment-cleanup",
  "segment-copy",
  "segment-undo",
  "navigate",
  "cine",
  "time",
  "sets",
  "transform",
  "mpr",
  "link",
  "fusion",
  "cad",
  "overlay",
  "tiles",
  "metadata",
  "histogram",
  "settings",
  "save-image",
  "save-image-dicom",
  "save-movie",
  "layout",
  "protocol",
]);

const DRAG_TOOLS = frozen(["scroll", "window", "zoom", "pan", "rotate", "crosshair"]);
/** What each mouse button, and the wheel, can be given. */
export const MOUSE_TOOLS = Object.freeze({
  left: frozen([...DRAG_TOOLS, "measure", ...MEASURE_TOOLS.map((name) => `measure-${name}`), "segment", ...SEGMENT_TOOLS.map((name) => `segment-${name}`)]),
  middle: DRAG_TOOLS,
  right: DRAG_TOOLS,
  wheel: frozen(["scroll", "zoom"]),
});

const PRESET_KEYS = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`window-preset-${i + 1}`, [String(i + 1)]]));
/** Every command a key can be given, with the keys it has when the host says nothing. */
export const COMMANDS = Object.freeze({
  "previous-series": ["Shift+ArrowUp"],
  "next-series": ["Shift+ArrowDown"],
  "previous-page": ["PageUp"],
  "next-page": ["PageDown"],
  "previous-image": ["ArrowUp"],
  "next-image": ["ArrowDown"],
  "previous-instance": ["ArrowLeft"],
  "next-instance": ["ArrowRight"],
  "first-image": ["Home"],
  "last-image": ["End"],
  "tool-scroll": ["S"],
  "tool-window": ["W"],
  "tool-zoom": ["Z"],
  "tool-pan": ["P"],
  "tool-crosshair": ["C"],
  "measure-length": ["M"],
  "measure-angle": ["G"],
  "measure-cobb": ["O"],
  "measure-ellipse": ["E"],
  "measure-rect": ["X"],
  "measure-freehand": ["F"],
  "measure-polygon": ["U"],
  "measure-arrow": ["Q"],
  "measure-text": ["T"],
  "measure-count": ["D"],
  "count-next-class": ["Shift+D"],
  "delete-measurement": ["Delete", "Backspace"],
  "segment-brush": ["B"],
  "segment-eraser": ["R"],
  "segment-freehand": [],
  "segment-polygon": [],
  "segment-grow": [],
  "segment-shape": [],
  "segment-interpolate": [],
  "segment-islands": [],
  "segment-holes": [],
  "segment-smooth": [],
  "segment-copy-previous": [],
  "segment-copy-next": [],
  "segment-undo": ["Ctrl+Z", "Meta+Z"],
  "segment-redo": ["Ctrl+Shift+Z", "Meta+Shift+Z"],
  cancel: ["Escape"],
  "window-auto": ["A"],
  "window-default": ["0"],
  ...PRESET_KEYS,
  "key-image": ["K"],
  "link-group": ["L"],
  "volume-3d": ["V"],
  "fusion-toggle": ["H"],
  "fusion-less": ["["],
  "fusion-more": ["]"],
  "previous-slide": [","],
  "next-slide": ["."],
  "reading-next-step": [],
  "reading-previous-step": [],
});
/** The keys of commands that only mean something while a reading protocol runs: any other command, and an extension's, has them first. */
export const READING_KEYS = Object.freeze({ "reading-next-step": "N", "reading-previous-step": "Shift+N" });
export const COMMAND_IDS = frozen(Object.keys(COMMANDS));

/** The tool a command belongs to: hidden, its keys do nothing. The keys that move through the images have none. */
export const COMMAND_TOOL = Object.freeze({
  ...Object.fromEntries(["scroll", "window", "zoom", "pan", "crosshair"].map((tool) => [`tool-${tool}`, tool])),
  ...Object.fromEntries(MEASURE_TOOLS.map((name) => [`measure-${name}`, `measure-${name}`])),
  "delete-measurement": "measure",
  ...Object.fromEntries(SEGMENT_TOOLS.map((name) => [`segment-${name}`, `segment-${name}`])),
  "segment-interpolate": "segment-interpolate",
  ...Object.fromEntries(["islands", "holes", "smooth"].map((name) => [`segment-${name}`, "segment-cleanup"])),
  "segment-copy-previous": "segment-copy",
  "segment-copy-next": "segment-copy",
  "segment-undo": "segment-undo",
  "segment-redo": "segment-undo",
  "count-next-class": "measure-count",
  "window-auto": "window",
  "window-default": "window",
  ...Object.fromEntries(Object.keys(PRESET_KEYS).map((id) => [id, "window"])),
  "link-group": "link",
  "volume-3d": "mpr",
  "fusion-toggle": "fusion",
  "fusion-less": "fusion",
  "fusion-more": "fusion",
});

export const PANEL_IDS = frozen(["series", "findings", "segments", "report", "documents"]);
export const PATIENT_FIELDS = frozen(["name", "id", "sex", "birthDate", "accession"]);
export const CORNERS = frozen(["tl", "tr", "bl", "br"]);
/** The overlay's values: the first four are the pane's own (a click opens their menu), the others are plain text. */
export const OVERLAY_FIELDS = frozen([
  "series",
  "image",
  "window",
  "zoom",
  "patientName",
  "patientId",
  "patientBirthDate",
  "studyDate",
  "studyDescription",
  "accession",
]);
export const DATE_FORMATS = frozen(["YYYYMMDD", "YYYY-MM-DD", "MM/DD/YYYY", "DD/MM/YYYY"]);
/** Theme token -> the CSS variable it sets on the viewer's element, and the CSS property its value must be right for. */
export const THEME = Object.freeze({
  primary: ["--primary-color", "color"],
  background: ["--bg-dark", "color"],
  backgroundDeep: ["--bg-darker", "color"],
  text: ["--text-light", "color"],
  textMuted: ["--text-muted", "color"],
  border: ["--border-color", "color"],
  card: ["--card-bg", "color"],
  bar: ["--navbar-bg", "color"],
  font: ["--dv-font", "font-family"],
});
export const THEME_TOKENS = frozen(Object.keys(THEME));
export const ALLOW = frozen([
  "save",
  "measure",
  "segment",
  "keyImages",
  "registrationStore",
  "editOrgProtocols",
  "editOverlays",
  "editOrgOverlays",
  "exportImage",
  "exportMovie",
  "reading",
  "recordUse",
]);

// ---- keys ----

const NAMED_KEYS = [
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "Insert",
  "Delete",
  "Backspace",
  "Escape",
  "Space",
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
];
const NAMED = new Map(NAMED_KEYS.map((name) => [name.toLowerCase(), name]));
const MODIFIERS = ["Ctrl", "Alt", "Meta", "Shift"];
const isLetter = (key) => key.toLowerCase() !== key.toUpperCase();

function written(modifiers, key) {
  return [...MODIFIERS.filter((name) => modifiers.has(name)), key].join("+");
}

export function readKey(text) {
  if (typeof text !== "string") return null;
  const parts = /^(?:(.*)\+)?(\+|[^+]+)$/.exec(text.trim());
  if (!parts) return null;
  const modifiers = new Set();
  for (const word of parts[1] === undefined ? [] : parts[1].split("+")) {
    const name = MODIFIERS.find((m) => m.toLowerCase() === word.trim().toLowerCase());
    if (!name || modifiers.has(name)) return null;
    modifiers.add(name);
  }
  const last = parts[2].trim();
  const named = NAMED.get(last.toLowerCase());
  if (named) return written(modifiers, named);
  if ([...last].length !== 1) return null;
  // A sign is what the keyboard types, with or without Shift.
  if (!isLetter(last) && modifiers.has("Shift")) return null;
  return written(modifiers, last.toUpperCase());
}

export function keyOfEvent(event) {
  if (!event || typeof event.key !== "string") return null;
  const key = event.key === " " ? "Space" : event.key;
  const single = [...key].length === 1;
  if (!single && !NAMED.has(key.toLowerCase())) return null;
  const modifiers = new Set();
  if (event.ctrlKey) modifiers.add("Ctrl");
  if (event.altKey) modifiers.add("Alt");
  if (event.metaKey) modifiers.add("Meta");
  if (event.shiftKey && (!single || isLetter(key))) modifiers.add("Shift");
  return written(modifiers, single ? key.toUpperCase() : NAMED.get(key.toLowerCase()));
}

export function bindKeys(shortcuts = {}) {
  const own = { ...shortcuts };
  const problems = [];
  const keysOf = (id) => (Object.hasOwn(own, id) ? (own[id] === null ? [] : [own[id]]) : COMMANDS[id]);
  // A key the host gave to one command while another has it: the host's isn't taken. Again, since the command it was for
  // has its own key back, which another of the host's may hold.
  for (let clean = false; !clean; ) {
    clean = true;
    const holder = new Map();
    for (const id of COMMAND_IDS) {
      for (const key of keysOf(id)) {
        const first = holder.get(key);
        if (first === undefined) {
          holder.set(key, id);
          continue;
        }
        const [refused, kept] = Object.hasOwn(own, id) ? [id, first] : [first, id];
        problems.push(`shortcuts["${refused}"]: ${own[refused]} is the key of "${kept}"`);
        delete own[refused];
        clean = false;
        break;
      }
      if (!clean) break;
    }
  }
  const keys = {};
  const commands = new Map();
  for (const id of COMMAND_IDS) {
    keys[id] = keysOf(id);
    for (const key of keys[id]) commands.set(key, id);
  }
  return { keys, commands, shortcuts: own, problems };
}

// ---- reading ----

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isLanguageTag = (text) => {
  try {
    return Intl.getCanonicalLocales(text.trim()).length === 1;
  } catch {
    return false;
  }
};
const shown = (value) => {
  if (typeof value === "string") return `"${value}"`;
  if (Array.isArray(value)) return "a list";
  return value === null || typeof value !== "object" ? String(value) : "an object";
};

// Each reader gives the usable part of its section, or undefined; `say` takes what is wrong.
function readIds(value, ids, where, say) {
  if (!Array.isArray(value)) return void say(`${where}: must be a list, not ${shown(value)}`);
  const out = [];
  for (const id of value) {
    if (!ids.includes(id)) say(`${where}: ${shown(id)} is not known`);
    else if (!out.includes(id)) out.push(id);
  }
  return out;
}

// read(member, value) for each member of an object that is known.
function readMembers(value, known, where, say, read) {
  if (!isObject(value)) return void say(`${where}: must be an object, not ${shown(value)}`);
  const out = {};
  for (const [name, held] of Object.entries(value)) {
    if (held === undefined) continue;
    if (known && !known.includes(name)) {
      say(`${where}: "${name}" is not known`);
      continue;
    }
    const got = held === null ? null : read(name, held);
    if (got !== undefined) out[name] = got;
  }
  return out;
}

function readPresets(list, where, say) {
  if (!Array.isArray(list)) return void say(`${where}: must be a list, not ${shown(list)}`);
  const out = [];
  list.forEach((preset, i) => {
    const right =
      isObject(preset) &&
      typeof preset.name === "string" &&
      preset.name.trim() !== "" &&
      Number.isFinite(preset.center) &&
      Number.isFinite(preset.width) &&
      preset.width > 0;
    if (right) out.push({ name: preset.name.trim(), center: preset.center, width: preset.width });
    else say(`${where}[${i}]: must be { name, center, width }, with a width over 0`);
  });
  return out;
}

function readOverlay(value, say) {
  if (isObject(value)) {
    const { set, problems } = readSet(value);
    problems.forEach((text) => say(`overlay: ${text}`));
    return set || undefined;
  }
  if (!Array.isArray(value)) return void say(`overlay: must be { version, rules } or a list of corners, not ${shown(value)}`);
  const out = [];
  const used = new Set();
  value.forEach((part, i) => {
    const where = `overlay[${i}]`;
    if (!isObject(part)) return say(`${where}: must be { corner, fields }`);
    if (!CORNERS.includes(part.corner)) return say(`${where}: corner ${shown(part.corner)} is not known`);
    if (out.some((p) => p.corner === part.corner)) return say(`${where}: corner "${part.corner}" is there twice`);
    const fields = readIds(part.fields, OVERLAY_FIELDS, `${where}.fields`, say);
    if (!fields) return undefined;
    const free = fields.filter((field) => {
      if (used.has(field)) say(`${where}.fields: "${field}" is in another corner already`);
      return !used.has(field);
    });
    free.forEach((field) => used.add(field));
    out.push({ corner: part.corner, fields: free });
    return undefined;
  });
  return out;
}

/**
 * A label of a segment: { id, name, color, type?, category?, anatomicRegion?, laterality? }, the codes { value, scheme, meaning }. What can't be used
 * is told to `say`; undefined then.
 */
export function readSegmentLabel(label, where, say) {
  if (!isObject(label)) return void say(`${where}: must be { id, name, color }`);
  const isText = (value) => typeof value === "string" && value.trim() !== "";
  for (const name of ["id", "name"]) if (!isText(label[name])) return void say(`${where}.${name}: must be text`);
  if ([...label.name.trim()].length > 64) return void say(`${where}.name: is longer than 64 characters`);
  if (typeof label.color !== "string" || !/^#[0-9a-f]{6}$/i.test(label.color)) return void say(`${where}.color: must be "#rrggbb", not ${shown(label.color)}`);
  const out = { id: label.id, name: label.name.trim(), color: label.color.toLowerCase() };
  for (const name of ["type", "category", "anatomicRegion"]) {
    const code = label[name];
    if (code === undefined || code === null) continue;
    if (!isObject(code) || !["value", "scheme", "meaning"].every((k) => isText(code[k]))) return void say(`${where}.${name}: must be { value, scheme, meaning }`);
    out[name] = { value: code.value.trim(), scheme: code.scheme.trim(), meaning: code.meaning.trim() };
  }
  if (label.laterality !== undefined && label.laterality !== null) {
    if (!["R", "L", "B", "U"].includes(label.laterality)) return void say(`${where}.laterality: must be "R", "L", "B" or "U"`);
    out.laterality = label.laterality;
  }
  return out;
}

const SEGMENTATION = { overlap: ["replace", "allow"], encoding: ["binary", "labelmap", "fractional", "rtstruct"] };

const READERS = {
  tools: (value, say) =>
    readMembers(value, ["hide", "mouse"], "tools", say, (name, held) => {
      if (name === "hide") return readIds(held, TOOL_IDS, "tools.hide", say);
      return readMembers(held, Object.keys(MOUSE_TOOLS), "tools.mouse", say, (button, tool) => {
        if (MOUSE_TOOLS[button].includes(tool)) return tool;
        const known = TOOL_IDS.includes(tool);
        return void say(`tools.mouse.${button}: ${shown(tool)} ${known ? "can't be used there" : "is not known"}`);
      });
    }),
  shortcuts: (value, say) =>
    readMembers(value, COMMAND_IDS, "shortcuts", say, (id, text) => {
      const key = readKey(text);
      return key === null ? void say(`shortcuts["${id}"]: ${shown(text)} is no key`) : key;
    }),
  windowPresets: (value, say) => {
    const read = readMembers(value, null, "windowPresets", say, (modality, list) =>
      readPresets(list, `windowPresets.${modality}`, say),
    );
    return read && Object.fromEntries(Object.entries(read).map(([modality, list]) => [modality.toUpperCase(), list]));
  },
  panels: (value, say) =>
    readMembers(value, ["hide", "open"], "panels", say, (name, held) => {
      const ids = readIds(held, PANEL_IDS, `panels.${name}`, say);
      if (!ids || name === "hide" || !ids.includes("documents")) return ids;
      say('panels.open: "documents" is a window of its own, which only a click can open');
      return ids.filter((id) => id !== "documents");
    }),
  patientBar: (value, say) => {
    const fields = readIds(value, PATIENT_FIELDS, "patientBar", say);
    if (!fields || fields.includes("name")) return fields;
    say('patientBar: "name" can\'t be left out, it comes first');
    return ["name", ...fields];
  },
  overlay: readOverlay,
  dateFormat: (value, say) => {
    if (DATE_FORMATS.includes(value)) return value;
    return void say(`dateFormat: ${shown(value)} is not one of ${DATE_FORMATS.join(", ")}`);
  },
  // Read when the viewer is mounted (src/shell/language.js); session.configure can't change them (apply.js).
  language: (value, say) => {
    if (typeof value === "string" && isLanguageTag(value)) return value.trim();
    return void say(`language: ${shown(value)} is no language tag (BCP 47, such as "es-419")`);
  },
  messages: (value, say) => {
    if (!isObject(value)) return void say(`messages: must be an object of English text and its translation, not ${shown(value)}`);
    const out = {};
    for (const [text, translated] of Object.entries(value)) {
      // Blank is no translation: a refusal without its words would be none (src/viewer/i18n.js).
      const isText = (value) => typeof value === "string" && value.trim() !== "";
      const forms = isObject(translated) && Object.values(translated).every(isText);
      if (isText(translated) || (forms && translated.other)) out[text] = translated;
      else say(`messages[${JSON.stringify(text)}]: must be text that isn't blank, or plural forms with "other", not ${shown(translated)}`);
    }
    return out;
  },
  theme: (value, say, { supports }) =>
    readMembers(value, THEME_TOKENS, "theme", say, (token, text) => {
      const property = THEME[token][1];
      if (typeof text !== "string" || text.trim() === "" || !supports(property, text))
        return void say(`theme.${token}: ${shown(text)} is no ${property === "color" ? "colour" : "font"}`);
      return text;
    }),
  segmentation: (value, say) =>
    readMembers(value, ["labels", "overlap", "encoding", "shown"], "segmentation", say, (name, held) => {
      if (name === "shown") return typeof held === "boolean" ? held : void say(`segmentation.shown: must be true or false, not ${shown(held)}`);
      if (name !== "labels") {
        if (SEGMENTATION[name].includes(held)) return held;
        return void say(`segmentation.${name}: ${shown(held)} is not one of ${SEGMENTATION[name].join(", ")}`);
      }
      if (!Array.isArray(held)) return void say(`segmentation.labels: must be a list, not ${shown(held)}`);
      const labels = [];
      held.forEach((label, i) => {
        const read = readSegmentLabel(label, `segmentation.labels[${i}]`, say);
        if (read && labels.some((l) => l.id === read.id)) say(`segmentation.labels[${i}].id: ${shown(read.id)} is there twice`);
        else if (read) labels.push(read);
      });
      return labels;
    }),
  measurementReport: (value, say) => {
    if (typeof value === "boolean") return value;
    return void say(`measurementReport: must be true or false, not ${shown(value)}`);
  },
  cadMarks: (value, say) => {
    if (typeof value === "boolean") return value;
    return void say(`cadMarks: must be true or false, not ${shown(value)}`);
  },
  overlayPlanes: (value, say) => {
    if (typeof value === "boolean") return value;
    return void say(`overlayPlanes: must be true or false, not ${shown(value)}`);
  },
  updates: (value, say) => {
    if (typeof value === "boolean") return value;
    return void say(`updates: must be true or false, not ${shown(value)}`);
  },
  notice: (value, say) => {
    if (typeof value === "string") return value;
    return void say(`notice: must be text or null, not ${shown(value)}`);
  },
  allow: (value, say) =>
    readMembers(value, ALLOW, "allow", say, (name, held) => {
      if (typeof held === "boolean") return held;
      return void say(`allow.${name}: must be true or false, not ${shown(held)}`);
    }),
};
export const CONFIG_KEYS = frozen(Object.keys(READERS));

export function readConfig(given, { supports = () => true } = {}) {
  const problems = [];
  const say = (text) => void problems.push(`config.${text}`);
  if (given === undefined || given === null) return { config: {}, problems };
  if (!isObject(given)) return { config: {}, problems: [`config: must be an object, not ${shown(given)}`] };
  const config = {};
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(READERS, name)) {
      say(`${name}: is not known`);
      continue;
    }
    try {
      const value = given[name];
      const read = value === undefined || value === null ? value : READERS[name](value, say, { supports });
      if (read !== undefined) config[name] = read;
    } catch (error) {
      say(`${name}: can't be read (${error && error.message ? error.message : error})`);
    }
  }
  return { config, problems };
}

export function mergeConfig(config, partial) {
  const out = { ...config };
  for (const [key, given] of Object.entries(partial)) {
    if (given === null && key !== "notice") delete out[key];
    else if (key === "overlay") out[key] = given; // rules are one whole
    else out[key] = key === "shortcuts" ? { ...out[key], ...given } : merged(out[key], given);
  }
  return out;
}

// A section, or a member of one: a null in it takes out what there was.
function merged(had, given) {
  if (!isObject(given)) return given;
  const out = isObject(had) ? { ...had } : {};
  for (const [name, value] of Object.entries(given)) {
    if (value === null) delete out[name];
    else out[name] = merged(out[name], value);
  }
  return out;
}
