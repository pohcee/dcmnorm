// Which rule says what a corner has, and the text of it.
import { CORNERS, plain } from "./check.js";
import { DEFAULT_RULES, VALUES } from "./defaults.js";
import { cut, reader, written } from "./header.js";
import { ageText, hasRole, roleText } from "./roles.js";

const asIs = (text, params = {}) => text.replace(/\{(\w+)\}/g, (all, name) => (name in params ? String(params[name]) : all));
const lower = (value) => String(value).trim().toLowerCase();

// read: `reader` of the image's headers, the same one for all rules.
function fits(match, image, read) {
  const { view = "stack", study } = image;
  const raw = (tag, creator) => read({ tag, creator });
  const tests = {
    modalities: (list) => list.some((one) => lower(one) === lower(raw("Modality"))),
    sopClassUids: (list) => list.includes(raw("SOPClassUID")),
    views: (list) => list.includes(view),
    study: (list) => list.some((one) => hasRole(study, one)),
    bodyParts: (list) => list.some((one) => lower(raw("BodyPartExamined")).includes(lower(one))),
    descriptions: (list) => ["SeriesDescription", "ProtocolName"].some((tag) => list.some((one) => lower(raw(tag)).includes(lower(one)))),
    imageTypes: (list) => {
      const types = raw("ImageType").split("\\").map(lower);
      return list.every((one) => types.includes(lower(one)));
    },
    attributes: (list) => list.every(({ tag, creator, ...test }) => {
      const text = raw(tag, creator);
      const values = text ? text.split("\\").map(lower) : [];
      if (test.exists !== undefined && test.exists !== !!text) return false;
      if (test.in && !test.in.some((one) => values.includes(lower(one)))) return false;
      if (test.contains && !test.contains.some((one) => lower(text).includes(lower(one)))) return false;
      if (test.min === undefined && test.max === undefined) return true;
      const number = values.length ? Number(values[0]) : NaN;
      return Number.isFinite(number) && !(number < test.min) && !(number > test.max);
    }),
  };
  return Object.entries(match || {}).every(([name, wanted]) => wanted === undefined || tests[name](wanted));
}

/** The rules in the order they are asked: the organisation's locked ones, the reader's, the organisation's, the viewer's. */
export function rulesInOrder({ org = null, personal = null } = {}) {
  const orgRules = (org && org.rules) || [];
  const isOff = [org, personal].some((set) => set && set.defaults === false);
  return [
    ...orgRules.filter((rule) => rule.locked).map((rule) => ({ rule, scope: "org" })),
    ...((personal && personal.rules) || []).map((rule) => ({ rule, scope: "personal" })),
    ...orgRules.filter((rule) => !rule.locked).map((rule) => ({ rule, scope: "org" })),
    ...(isOff ? [] : DEFAULT_RULES.rules.map((rule) => ({ rule, scope: "builtin" }))),
  ];
}

/** The rules that fit a pane, in that order: [{ rule, scope }]. */
export const fitting = (sets, image, read = reader(image.headers, image.frame)) => rulesInOrder(sets).filter(({ rule }) => fits(rule.match, image, read));

// The plain ones of VALUES.
function calculated(id, { headers, frame, study, values = {} }, t, date) {
  if (Object.hasOwn(values, id)) return values[id];
  const first = reader((headers || []).slice(0, 1), frame); // of the study: any of its images says it
  const of = (tag) => written(first({ tag }), { tag }, date);
  const read = {
    studyDate: () => of("StudyDate"),
    studyRole: () => roleText(study, t),
    studyAge: () => ageText(study && study.age, t),
    studyDescription: () => of("StudyDescription"),
    accession: () => of("AccessionNumber"),
    patientName: () => of("PatientName"),
    patientId: () => of("PatientID"),
    patientBirthDate: () => of("PatientBirthDate"),
  }[id];
  return read ? read() : "";
}

/** The text of one value of a rule, without its before and after; "" for none. */
export function shownOf(value, image = {}, { t = asIs, date = (text) => text } = {}, read = reader(image.headers, image.frame)) {
  if (value.text !== undefined) return plain(value.text);
  if (value.tag !== undefined) return written(read(value), { ...value, tag: read.tagOf(value) }, date);
  return cut(plain(calculated(value.value, image, t, date)).trim());
}

/**
 * What the corners of a pane have.
 *
 * sets: { org, personal }, as readSet gives them. image: { headers, frame, view, study, values }: the flat metadata of the image, or of all that
 * the view is made of; the frame, from 0, or a list with each header's; one of VIEWS; what rolesOf says of the study; the texts that a host without a viewer
 * has for calculated values, by their id.
 * options: t, date(yyyymmdd): the viewer's words and dates.
 * -> { tl, tr, bl, br }, each { rule: its id, scope, lines }. A line is a list of { value | tag | text, own?, before, after, shown }. shown: the
 * text of it; of an `own` value, which the pane itself has, only what `values` says. Lines without anything to show are left out, but
 * not those with an `own` value. A corner that no rule sets has no lines.
 */
export function resolve(sets, image = {}, options = {}) {
  const read = reader(image.headers, image.frame);
  const order = fitting(sets, image, read);
  const taken = new Set(); // own values: each is in one place, where the rule that is asked first puts it
  const chosen = CORNERS.map((id) => [id, order.find(({ rule }) => rule.corners[id])]);
  const out = {};
  for (const [id, found] of [...chosen].sort(([, a], [, b]) => order.indexOf(a) - order.indexOf(b))) {
    const lines = [];
    for (const line of found ? found.rule.corners[id] : []) {
      const values = [];
      for (const value of line) {
        const { own, slide } = value.value ? VALUES[value.value] : {};
        if (own && (taken.has(value.value) || (slide && image.view !== "slide"))) continue;
        if (own) taken.add(value.value);
        values.push({ ...value, ...(own ? { own } : {}), shown: shownOf(value, image, options, read) });
      }
      const says = values.filter((value) => value.text === undefined);
      if (values.length && (says.length ? says.some((value) => value.own || value.shown) : line.every((value) => value.text !== undefined))) {
        lines.push(values.filter((value) => value.own || value.shown));
      }
    }
    out[id] = { rule: found ? found.rule.id : null, scope: found ? found.scope : null, lines };
  }
  return Object.fromEntries(CORNERS.map((id) => [id, out[id]]));
}

/** The older form of config.overlay, a list of { corner, fields }, as a set: it says all four corners. */
export function setOfList(list) {
  const fieldsOf = (id) => ((list.find((part) => part.corner === id) || {}).fields || []).map((value) => (id === "tl" && value === "image" ? [{ value }, { value: "link" }] : [{ value }]));
  return { version: 1, rules: [{ id: "config:overlay", match: {}, corners: Object.fromEntries(CORNERS.map((id) => [id, fieldsOf(id)])) }] };
}
