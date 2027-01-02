// What a reading protocol is held to (docs/viewer.md "Reading protocols"): a list of steps, each with an ordinary hanging protocol
// body. It goes from one reader to another and from one patient to the next, so it says places by marks, never by position, and
// anything that looks like an identifier or a date is refused.
//
//   readingChecks(validateHanging) -> { validate, read }   validateHanging(protocol) -> { valid, errors }: what a step's hang is held to.
//     The headless module (index.js) brings its own rules; the viewer's page (page.js) has them already and must not load them twice.

export const TYPE = "dcmnorm-reading-protocol";
export const VERSION = 1;
export const LIMITS = Object.freeze({ steps: 40, marks: 12, text: 600, bytes: 256 * 1024 });
export const TOOLS = Object.freeze(["scroll", "window", "zoom", "pan", "crosshair"]);
export const MEASURES = Object.freeze(["length", "angle", "cobb", "ellipse", "rect", "freehand", "polygon", "arrow", "text", "count"]);
export const NEEDS = Object.freeze(["time", "prior", "outlines"]);
const ELSE = ["ask", "middle", "skip"];
const OUTLINES = ["none", "mark", "all-times"];
const REVIEWS = ["draft", "reviewed"];

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "" && value.length <= LIMITS.text;
const isId = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isIndex = (value) => Number.isInteger(value) && value >= 0;
const listOf = (is, most = 20) => (value) => Array.isArray(value) && value.length <= most && value.every(is);
const oneOf = (list) => [(value) => list.includes(value), `one of ${list.join(", ")}`];
// A pattern is tried on names of structures while the page waits, so one that could take very long isn't allowed: what repeats a group,
// looks around or back, or has many parts without an end.
const isQuick = (pattern) => {
  const plain = pattern.replace(/\\[1-9k]/g, "(?=").replace(/\\./g, "a").replace(/\[[^\]]*\]/g, "a");
  return !/\)[*+{]|\(\?[^:]/.test(plain) && (plain.match(/[*+{]/g) || []).length <= 3;
};
const isPattern = (value) => {
  if (!isText(value) || value.length > 200 || !isQuick(value)) return false;
  try {
    return !!new RegExp(value, "i");
  } catch {
    return false;
  }
};
/** Whether a structure has a name that the pattern is for. */
export const fitsName = (pattern, name) => new RegExp(pattern, "i").test(String(name || "").slice(0, 64));
const TEXT = [isText, `a text of up to ${LIMITS.text} characters`];
const ID = [isId, "small letters, digits and hyphens"];
const LINK = [(value) => isText(value) && /^https:\/\//.test(value), "an https address"];

const PROTOCOL = {
  type: oneOf([TYPE]),
  version: oneOf([VERSION]),
  id: ID,
  name: TEXT,
  match: [isObject, "an object"],
  review: [isObject, "an object"],
  marks: [isObject, "an object"],
  steps: [(value) => Array.isArray(value) && value.length > 0 && value.length <= LIMITS.steps, `a list of 1 to ${LIMITS.steps}`],
};
const WORDS = [listOf(isText), "a list of words"];
const MATCH = { modalities: WORDS, bodyParts: WORDS, descriptions: WORDS, overTime: [(value) => typeof value === "boolean", "true or false"] };
const REVIEW = { status: oneOf(REVIEWS), by: TEXT, note: TEXT };
const MARK = { label: TEXT, structure: [isPattern, "a regular expression"], else: oneOf(ELSE), all: [(value) => typeof value === "boolean", "true or false"] };
const STEP = {
  id: ID,
  title: TEXT,
  needs: [listOf((need) => typeof need === "string"), "a list of words"],
  hang: [isObject, "a hanging protocol's layout and panes"],
  panes: [listOf((one) => one === null || isObject(one), 16), "a list, one for each pane"],
  outlines: oneOf(OUTLINES),
  play: [listOf(isObject, 16), "a list"],
  scroll: [isObject, "an object"],
  tool: oneOf(TOOLS),
  ask: [isObject, "an object"],
  keyImage: [(value) => typeof value === "boolean", "true or false"],
  report: [isObject, "an object"],
  guide: [isObject, "an object"],
};
const HANG = ["layout", "panes", "link", "studies", "priors", "emptyPanes"];
const PLACE = { at: [isObject, "an object"], zoom: [(value) => isNumber(value) && value > 0 && value <= 64, "a number from 0 to 64"], time: [(value) => value === "farthest" || (isNumber(value) && value >= 0 && value < 100), `0 to 100 percent, or "farthest"`] };
const AT = { mark: ID, offsetMm: [isNumber, "a number"], centered: [(value) => typeof value === "boolean", "true or false"] };
const PLAY = { pane: [isIndex, "a pane's index"], fps: [(value) => isNumber(value) && value > 0 && value <= 120, "a number up to 120"] };
const SCROLL = { pane: PLAY.pane, mark: ID, mm: [(value) => Array.isArray(value) && value.length === 2 && value.every(isNumber), "two numbers"] };
const ASK = { measure: oneOf(MEASURES), mark: ID, pane: PLAY.pane };
const REPORT = { mark: ID, findings: [(value) => typeof value === "string" && value.length <= 4000, "a text"], impression: [(value) => typeof value === "string" && value.length <= 4000, "a text"] };
const GUIDE = { say: TEXT, why: TEXT, sources: [listOf(isObject), "a list"] };
const SOURCE = { title: TEXT, url: LINK };

// What a patient's data looks like: a UID, a date. Numbers of a measurement aren't told from others; the recorder asks the reader.
const PATIENT = [
  [/(?<![\d.])[0-2](?:\.(?:0|[1-9]\d*)){5,}/, "a UID"],
  [/(?<!\d)(?:19|20)\d\d[-/.]?(?:0[1-9]|1[0-2])[-/.]?(?:0[1-9]|[12]\d|3[01])(?!\d)/, "a date"],
  [/(?<![\d/.-])[0-3]?\d([-/.])[0-3]?\d\1(?:19|20)\d\d(?!\d)/, "a date"],
];

/** The texts in `value` with something of a patient in them: [[where, what]]. */
export function patientData(value, where = "the protocol") {
  if (typeof value === "string") return PATIENT.filter(([pattern]) => pattern.test(value)).map(([, what]) => [where, what]);
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((held, i) => patientData(held, `${where} ${i + 1}`));
  // The address of a source may have a number like one.
  return Object.entries(value).flatMap(([key, held]) => [...patientData(key, where), ...(key === "url" && LINK[0](held) ? [] : patientData(held, `${where}, ${key}`))]);
}

export function readingChecks(validateHanging) {
  /** `errors` name each thing that is wrong, for a person. */
  function validate(protocol) {
    const errors = [];
    if (!isObject(protocol)) return { valid: false, errors: ["a reading protocol is an object"] };
    if (protocol.type !== TYPE) return { valid: false, errors: [`this is not a reading protocol (type "${TYPE}")`] };
    if (isNumber(protocol.version) && protocol.version > VERSION) return { valid: false, errors: ["it is of a newer version of the viewer"] };
    const members = (value, known, where, needed = []) => {
      if (!isObject(value)) return void errors.push(`${where} must be an object`);
      for (const key of needed) if (value[key] === undefined) errors.push(`${where}: ${key} is missing`);
      for (const [key, held] of Object.entries(value)) {
        if (!Object.hasOwn(known, key)) errors.push(`${where}: ${key} is not known`);
        else if (held !== undefined && !known[key][0](held)) errors.push(`${where}: ${key} must be ${known[key][1]}`);
      }
    };
    members(protocol, PROTOCOL, "the protocol", ["type", "version", "id", "name", "steps"]);
    if (isObject(protocol.match)) members(protocol.match, MATCH, "match");
    if (isObject(protocol.review)) members(protocol.review, REVIEW, "review", ["status"]);
    const marks = isObject(protocol.marks) ? protocol.marks : {};
    if (Object.keys(marks).length > LIMITS.marks) errors.push(`no more than ${LIMITS.marks} marks`);
    for (const [id, mark] of Object.entries(marks)) {
      if (!isId(id)) errors.push(`mark ${id}: its name must be ${ID[1]}`);
      members(mark, MARK, `mark ${id}`);
    }
    const ids = new Set();
    (Array.isArray(protocol.steps) ? protocol.steps.slice(0, LIMITS.steps) : []).forEach((step, n) => {
      const where = `step ${n + 1}`;
      members(step, STEP, where, ["id", "title", "hang"]);
      if (!isObject(step)) return;
      if (ids.has(step.id)) errors.push(`${where}: another step has the id ${step.id}`);
      ids.add(step.id);
      const hasMark = (id, of) => id === undefined || Object.hasOwn(marks, id) || void errors.push(`${of}: there is no mark ${id}`);
      for (const need of Array.isArray(step.needs) ? step.needs : []) if (!NEEDS.includes(need) && !Object.hasOwn(marks, need)) errors.push(`${where}: needs ${need}, which is neither a mark nor one of ${NEEDS.join(", ")}`);
      let count = 0;
      if (isObject(step.hang)) {
        for (const key of Object.keys(step.hang)) if (!HANG.includes(key)) errors.push(`${where}: hang has no ${key}`);
        errors.push(...validateHanging({ name: "step", ...step.hang }).errors.map((text) => `${where}: ${text}`));
        count = Array.isArray(step.hang.panes) ? step.hang.panes.length : 0;
      }
      const hasPane = (pane, of) => !isIndex(pane) || pane < count || void errors.push(`${of}: there is no pane ${pane}`);
      if (Array.isArray(step.panes)) {
        if (step.panes.length > count) errors.push(`${where}: panes has more than hang`);
        step.panes.filter(isObject).forEach((place, i) => {
          members(place, PLACE, `${where}, pane ${i + 1}`);
          if (!isObject(place.at)) return;
          members(place.at, AT, `${where}, pane ${i + 1}, at`, ["mark"]);
          hasMark(place.at.mark, `${where}, pane ${i + 1}`);
        });
      }
      for (const [key, known, needed] of [["scroll", SCROLL, ["pane", "mm"]], ["ask", ASK, []], ["report", REPORT, []], ["guide", GUIDE, ["say"]]]) {
        if (!isObject(step[key])) continue;
        members(step[key], known, `${where}, ${key}`, needed);
        hasPane(step[key].pane, `${where}, ${key}`);
        hasMark(step[key].mark, `${where}, ${key}`);
      }
      if (isObject(step.ask) && (step.ask.measure === undefined) === (step.ask.mark === undefined)) errors.push(`${where}: ask is for a measure or a mark`);
      for (const one of Array.isArray(step.play) ? step.play : []) {
        members(one, PLAY, `${where}, play`, ["pane"]);
        if (isObject(one)) hasPane(one.pane, `${where}, play`);
      }
      for (const source of (isObject(step.guide) && Array.isArray(step.guide.sources) && step.guide.sources) || []) members(source, SOURCE, `${where}, source`, ["title"]);
    });
    for (const [where, what] of patientData(protocol)) errors.push(`${where}: ${what} can't be in a protocol`);
    return { valid: errors.length === 0, errors };
  }

  /** A file's content (the object or its text), checked. Throws an Error with the code "not-a-reading-protocol" and `errors`. */
  function read(given) {
    const refuse = (errors) => {
      throw Object.assign(new Error(errors[0]), { code: "not-a-reading-protocol", errors });
    };
    let protocol = given;
    if (typeof given === "string") {
      if (given.length > LIMITS.bytes) refuse(["the file is too large"]);
      try {
        protocol = JSON.parse(given);
      } catch {
        refuse(["the file isn't JSON"]);
      }
    }
    // As a file has it: without the members that are undefined.
    let plain;
    try {
      plain = JSON.parse(JSON.stringify(protocol));
    } catch {
      refuse(["a reading protocol is an object"]);
    }
    const { valid, errors } = validate(plain);
    if (!valid) refuse(errors);
    return plain;
  }

  return { validate, read };
}
