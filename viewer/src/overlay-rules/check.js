// What of a set of rules can be used, and what is said of the rest. Rules come from hosts, files and people: nothing of them is
// ever run or drawn as markup, and one that is wrong costs only itself.
import { stepsOf } from "./attributes.js";
import { VALUES } from "./defaults.js";

export const VERSION = 1;
export const CORNERS = Object.freeze(["tl", "tr", "bl", "br"]);
export const VIEWS = Object.freeze(["stack", "tiles", "plane", "3d", "slide", "document"]);
/** What a study is beside the open one, by the viewer's own reckoning (roles.js). Any other word is the host's. */
export const STUDY_ROLES = Object.freeze(["current", "prior", "sameDay", "later", "undated"]);
// around: characters of before and after. conditions: attributes of all rules of a set together, each of which is looked up in every image of a view.
export const LIMITS = Object.freeze({ rules: 100, lines: 8, values: 6, text: 200, around: 40, list: 100, role: 40, conditions: 200 });

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isText = (value, max = LIMITS.text) => typeof value === "string" && value.trim() !== "" && value.length <= max;
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
// Characters that would move, hide or reorder what is beside them: controls, and the marks that turn the direction.
// eslint-disable-next-line no-control-regex
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
// Marks without a width: of the direction, and joints. Not the two joiners (200c, 200d), which some names are written with.
// eslint-disable-next-line no-misleading-character-class
const MARKS = /[\u00ad\u061c\u200b\u200e\u200f\u2060-\u2064\u206a-\u206f\ufeff]/g;
/** `value` as one line of plain text. */
export const plain = (value) => String(value ?? "").replace(MARKS, "").replace(UNSEEN, " ");
const shown = (value) => {
  const text = plain(JSON.stringify(value) ?? value);
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
};
// What a rule draws may not have them at all: a mark before a patient's number would turn the number round.
const isPlain = (value) => plain(value) === value;
const HIDDEN = "must not have line breaks or characters that can't be seen";

/** Whether a host may call a study that ("baseline"): not a word that the viewer uses itself. */
export const isHostRole = (word) => isText(word, LIMITS.role) && !STUDY_ROLES.some((own) => own.toLowerCase() === word.trim().toLowerCase());

const words = (value) => Array.isArray(value) && value.length > 0 && value.length <= LIMITS.list && value.every((word) => isText(word));
const isPlace = (value) => value === "oldest" || (Number.isInteger(value) && value >= 1 && value <= 9);
const isRole = (value) => (isObject(value) ? Object.keys(value).length === 1 && isPlace(value.prior) : isText(value, LIMITS.role));

const MATCH = {
  modalities: [words, "a list of texts"],
  sopClassUids: [(value) => words(value) && value.every((uid) => /^[0-9.]{1,64}$/.test(uid)), "a list of UIDs"],
  views: [(value) => words(value) && value.every((view) => VIEWS.includes(view)), `a list of ${VIEWS.join(", ")}`],
  study: [(value) => Array.isArray(value) && value.length > 0 && value.length <= LIMITS.list && value.every(isRole), 'a list of roles, such as "prior" or { prior: 1 }'],
  bodyParts: [words, "a list of texts"],
  descriptions: [words, "a list of texts"],
  imageTypes: [words, "a list of texts"],
};
const ATTRIBUTE = {
  in: [words, "a list of texts"],
  contains: [words, "a list of texts"],
  exists: [(value) => typeof value === "boolean", "true or false"],
  min: [isNumber, "a number"],
  max: [isNumber, "a number"],
};

function checkMembers(value, members, where, say) {
  let isRight = true;
  for (const [name, held] of Object.entries(value)) {
    const wrong = !Object.hasOwn(members, name) ? "is not known" : held === undefined || members[name][0](held) ? "" : `must be ${members[name][1]}`;
    if (wrong) isRight = false;
    if (wrong) say(`${where}.${name}: ${wrong}`);
  }
  return isRight;
}

function readTag(value, where, say) {
  const list = Array.isArray(value.tag) ? value.tag : [value.tag];
  if (!list.length || list.length > 6) return void say(`${where}.tag: must be an attribute, or up to 6 to be tried in turn`);
  if (value.creator !== undefined && !isText(value.creator, 64)) return void say(`${where}.creator: must be a private creator's text`);
  for (const path of list) {
    const steps = stepsOf(path);
    if (typeof steps === "string") return void say(`${where}.tag: ${steps}`);
    if (steps.some((step) => step.hex) && !value.creator) return void say(`${where}.tag: a private tag needs its creator`);
  }
  return true;
}

const AROUND = [(value) => typeof value === "string" && value.length <= LIMITS.around && isPlain(value), `a text of up to ${LIMITS.around} characters, without line breaks or characters that can't be seen`];
const SHAPE = { before: AROUND, after: AROUND };
const TAG_SHAPE = {
  ...SHAPE,
  decimals: [(value) => Number.isInteger(value) && value >= 0 && value <= 6, "0 to 6"],
  max: [(value) => Number.isInteger(value) && value >= 1 && value <= LIMITS.text, `1 to ${LIMITS.text}`],
};

function readValue(value, where, say) {
  if (!isObject(value)) return void say(`${where}: must be { value }, { tag } or { text }`);
  const { value: id, tag, text, creator, ...shape } = value;
  if ([id, tag, text].filter((one) => one !== undefined).length !== 1) return void say(`${where}: must have one of value, tag and text`);
  if (text !== undefined) {
    if (!isText(text)) return void say(`${where}.text: must be a text of up to ${LIMITS.text} characters`);
    if (!isPlain(text)) return void say(`${where}.text: ${HIDDEN}`);
    return checkMembers(shape, {}, where, say) ? { text } : undefined;
  }
  if (id !== undefined) {
    if (typeof id !== "string" || !Object.hasOwn(VALUES, id)) return void say(`${where}.value: ${shown(id)} is not known`);
    return checkMembers(shape, SHAPE, where, say) ? { value: id, ...shape } : undefined;
  }
  if (!readTag(value, where, say) || !checkMembers(shape, TAG_SHAPE, where, say)) return undefined;
  return { tag, ...(creator === undefined ? {} : { creator }), ...shape };
}

function readCorners(corners, where, say) {
  if (!isObject(corners) || !Object.keys(corners).length) return void say(`${where}: must have a corner: ${CORNERS.join(", ")}`);
  const out = {};
  const own = new Set();
  for (const [id, lines] of Object.entries(corners)) {
    const at = `${where}.${id}`;
    if (!CORNERS.includes(id)) return void say(`${at}: is not a corner`);
    if (!Array.isArray(lines) || lines.length > LIMITS.lines) return void say(`${at}: must be a list of up to ${LIMITS.lines} lines`);
    out[id] = [];
    for (const [i, line] of lines.entries()) {
      if (!Array.isArray(line) || !line.length || line.length > LIMITS.values) return void say(`${at}[${i}]: must be a list of 1 to ${LIMITS.values} values`);
      const values = line.map((value, n) => readValue(value, `${at}[${i}][${n}]`, say));
      if (values.includes(undefined)) return undefined;
      for (const { value } of values) {
        if (!value || !VALUES[value].own) continue;
        if (own.has(value)) return void say(`${at}[${i}]: "${value}" is there twice`);
        if (VALUES[value].alone && values.length > 1) return void say(`${at}[${i}]: "${value}" needs a line of its own`);
        own.add(value);
      }
      out[id].push(values);
    }
  }
  return out;
}

function readMatch(match, where, say) {
  if (match === undefined) return {};
  if (!isObject(match)) return void say(`${where}: must be an object`);
  const { attributes, ...rest } = match;
  if (!checkMembers(rest, MATCH, where, say)) return undefined;
  if (attributes === undefined) return rest;
  if (!Array.isArray(attributes) || attributes.length > 20) return void say(`${where}.attributes: must be a list of up to 20`);
  for (const [i, attribute] of attributes.entries()) {
    const at = `${where}.attributes[${i}]`;
    if (!isObject(attribute)) return void say(`${at}: must be an object`);
    const { tag, creator, ...tests } = attribute;
    if (!readTag({ tag, creator }, at, say) || !checkMembers(tests, ATTRIBUTE, at, say)) return undefined;
    if (!Object.keys(tests).length) return void say(`${at}: must say in, contains, exists, min or max`);
  }
  return { ...rest, attributes };
}

function readRule(rule, where, say) {
  if (!isObject(rule)) return void say(`${where}: must be an object`);
  const { id, name, scope, locked, match, corners, ...more } = rule;
  const at = isText(id) ? `rule ${shown(id)}` : where;
  if (!isText(id)) return void say(`${where}.id: must be a text`);
  if (name !== undefined && !isText(name)) return void say(`${at}.name: must be a text of up to ${LIMITS.text} characters`);
  if (!isPlain(id) || !isPlain(name ?? "")) return void say(`${at}: its id and name ${HIDDEN}`);
  if (scope !== undefined && scope !== "org" && scope !== "personal") return void say(`${at}.scope: must be "org" or "personal"`);
  if (locked !== undefined && typeof locked !== "boolean") return void say(`${at}.locked: must be true or false`);
  if (locked && scope === "personal") return void say(`${at}.locked: only an organisation's rule can be`);
  if (!checkMembers(more, {}, at, say)) return undefined;
  const readMatched = readMatch(match, `${at}.match`, say);
  const readCornered = readMatched && readCorners(corners, `${at}.corners`, say);
  if (!readCornered) return undefined;
  return { id, ...(name === undefined ? {} : { name }), ...(scope === undefined ? {} : { scope }), ...(locked === undefined ? {} : { locked }), match: readMatched, corners: readCornered };
}

/** What of `given` can be used -> { set, problems }; set: null when nothing is. A copy: later changes of `given` don't count. */
export function readSet(given) {
  const problems = [];
  const say = (text) => void problems.push(text);
  let set;
  try {
    set = structuredClone(given);
  } catch {
    return { set: null, problems: ["the rules can't be read: they must be plain JSON"] };
  }
  if (!isObject(set)) return { set: null, problems: [`the rules must be { version, rules }, not ${shown(given)}`] };
  const { version, defaults, rules, ...more } = set;
  if (version !== VERSION) return { set: null, problems: [`version: must be ${VERSION}, not ${shown(version)}`] };
  checkMembers(more, {}, "rules", say);
  if (defaults !== undefined && typeof defaults !== "boolean") say("defaults: must be true or false");
  if (!Array.isArray(rules)) return { set: null, problems: [...problems, "rules: must be a list"] };
  if (rules.length > LIMITS.rules) say(`rules: only the first ${LIMITS.rules} are used`);
  const ids = new Set();
  const right = [];
  let conditions = 0;
  for (const [i, rule] of rules.slice(0, LIMITS.rules).entries()) {
    const read = readRule(rule, `rules[${i}]`, say);
    if (!read) continue;
    if (ids.has(read.id)) {
      say(`rule ${shown(read.id)}: is there twice`);
      continue;
    }
    const more = (read.match.attributes || []).length;
    if (conditions + more > LIMITS.conditions) {
      say(`rule ${shown(read.id)}: the rules have more than ${LIMITS.conditions} attributes to match, all together`);
      continue;
    }
    conditions += more;
    ids.add(read.id);
    right.push(read);
  }
  return { set: { version, ...(defaults === false ? { defaults } : {}), rules: right }, problems };
}

/** Whether every part of a set can be used -> { valid, errors }: a line for each thing that is wrong. */
export function validate(set) {
  const { problems } = readSet(set);
  return { valid: problems.length === 0, errors: problems };
}
