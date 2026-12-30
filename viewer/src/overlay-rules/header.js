// A rule's attributes in the headers of the images that a view shows: flat metadata by keyword, as readJson gives it (sequences are
// lists of items, private elements { vr, Value } by their tag).
import { stepsOf } from "./attributes.js";
import { LIMITS, plain } from "./check.js";

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const own = (item, name) => (isObject(item) && Object.hasOwn(item, name) ? item[name] : undefined);

// A private element: its block is where the creator says.
function privateOf(item, hex, creator) {
  if (!isObject(item)) return undefined;
  const group = hex.slice(0, 4);
  const wanted = creator.trim().toLowerCase();
  for (let block = 0x10; block <= 0xff; block++) {
    const at = block.toString(16).padStart(2, "0").toUpperCase();
    const said = textOf(own(item, `${group}00${at}`) ?? own(item, `${group}00${at}`.toLowerCase()));
    if (said.trim().toLowerCase() !== wanted) continue;
    const key = `${group}${at}${hex.slice(6)}`;
    const element = own(item, key) ?? own(item, key.toLowerCase());
    if (element !== undefined) return element;
  }
  return undefined;
}

function follow(item, steps, creator) {
  let at = item;
  for (const [i, step] of steps.entries()) {
    const value = step.hex ? privateOf(at, step.hex, creator || "") : own(at, step.keyword);
    if (i === steps.length - 1) return value;
    const items = isObject(value) && Array.isArray(value.Value) ? value.Value : value;
    at = Array.isArray(items) ? items[0] : undefined;
    if (!isObject(at)) return undefined;
  }
  return undefined;
}

// What the frame's functional groups say, then the shared ones: an enhanced image has its slice thickness there.
function inGroups(header, frame, steps, creator) {
  const itemOf = (sequence, i) => (Array.isArray(sequence) ? sequence[i] : undefined);
  for (const item of [itemOf(own(header, "PerFrameFunctionalGroupsSequence"), frame), itemOf(own(header, "SharedFunctionalGroupsSequence"), 0)]) {
    if (!isObject(item)) continue;
    const direct = follow(item, steps, creator);
    if (textOf(direct)) return direct;
    for (const macro of Object.values(item)) {
      const found = Array.isArray(macro) && isObject(macro[0]) ? follow(macro[0], steps, creator) : undefined;
      if (textOf(found)) return found;
    }
  }
  return undefined;
}

/** An element's value as text: a person's name as it is said, several values with commas; "" for none, and for a sequence. */
function textOf(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.every((one) => typeof one !== "object" || one === null) ? value.map(textOf).join("\\") : "";
  if ("Alphabetic" in value || "Ideographic" in value) return textOf(value.Alphabetic || value.Ideographic);
  if ("Value" in value) return textOf(value.Value);
  return "";
}

const known = new Map(); // path -> its steps: a view of many images asks for the same ones over and over
function stepsFor(path) {
  if (!known.has(path)) {
    if (known.size >= 1000) known.clear();
    known.set(path, stepsOf(path));
  }
  return known.get(path);
}

const NONE = Object.freeze({ text: "", tag: undefined });
// Of `tag` (one, or several in turn) in one header: the text as the file has it, and which of them has it.
function foundIn(header, { tag, creator }, frame = 0) {
  for (const path of Array.isArray(tag) ? tag : [tag]) {
    const steps = stepsFor(path);
    if (typeof steps === "string") continue;
    // What describes a frame goes before what the file says of all of them.
    const text = (textOf(inGroups(header, frame, steps, creator)) || textOf(follow(header, steps, creator))).trim();
    if (text) return { text, tag: path };
  }
  return NONE;
}

// The same of all images that a view is made of: nothing when they don't agree. frame: one for all, or a list with each one's.
function sharedIn(headers, given, frame = 0) {
  if (!headers || !headers.length) return NONE;
  const frameOf = (i) => (Array.isArray(frame) ? frame[i] : frame);
  const first = foundIn(headers[0], given, frameOf(0));
  if (first.text) for (let i = 1; i < headers.length; i++) if (foundIn(headers[i], given, frameOf(i)).text !== first.text) return NONE;
  return first;
}

const TIMES = new Set(["StudyTime", "SeriesTime", "AcquisitionTime", "ContentTime", "InstanceCreationTime", "PatientBirthTime", "ContrastBolusStartTime", "ContrastBolusStopTime", "RadiopharmaceuticalStartTime", "RadiopharmaceuticalStopTime", "PerformedProcedureStepStartTime", "PerformedProcedureStepEndTime", "ScheduledProcedureStepStartTime"]);
const time = (text) => (/^\d{4}/.test(text) ? `${text.slice(0, 2)}:${text.slice(2, 4)}${/^\d{6}/.test(text) ? `:${text.slice(4, 6)}` : ""}` : text);
// A value is of any length: no part of this can match the same digits in two ways.
const isNumeric = (text) => /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(text);

/**
 * What all of `headers` say of an attribute, which is looked up once: read({ tag, creator }) -> its text, "" for none and when they don't
 * agree; read.tagOf(the same) -> which of several tags has it. frame: from 0, one for all or a list with each header's.
 */
export function reader(headers, frame) {
  const found = new Map();
  const look = ({ tag, creator }) => {
    const key = JSON.stringify([tag, creator]);
    if (!found.has(key)) found.set(key, sharedIn(headers, { tag, creator }, frame));
    return found.get(key);
  };
  return Object.assign((given) => look(given).text, { tagOf: (given) => look(given).tag });
}

/** `text` in at most `max` characters, the last a "…" where it is cut. */
export function cut(text, max = LIMITS.text) {
  const characters = [...text];
  return characters.length > max ? `${characters.slice(0, max - 1).join("").trimEnd()}…` : text;
}

/** `raw`, the text of `tag`, as a reader wants it. date(yyyymmdd): in the viewer's format. */
export function written(raw, { tag, decimals, max = LIMITS.text }, date) {
  if (!raw) return "";
  const steps = stepsFor(tag);
  const keyword = typeof steps === "string" ? "" : steps.at(-1).keyword || "";
  const one = (text) => {
    const value = text.trim();
    if (/DateTime$/.test(keyword) && /^\d{12}/.test(value)) return `${date(value.slice(0, 8))} ${time(value.slice(8, 14))}`;
    if (/Date$/.test(keyword) && /^\d{8}$/.test(value)) return date(value);
    if (TIMES.has(keyword)) return time(value);
    if (/Name$/.test(keyword) && value.includes("^")) return value.split("=")[0].replace(/\^+/g, " ").trim();
    if (decimals !== undefined && isNumeric(value)) return String(Number(Number(value).toFixed(decimals)));
    return value;
  };
  return cut(plain(raw.split("\\").map(one).filter(Boolean).join(", ")).trim(), max);
}
