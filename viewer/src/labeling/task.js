// What a labeler is to do (docs/viewer.md "Labeling"), as the host writes it: checked, and with every default filled in.
//
//   readTask(given) -> task; throws a TypeError that names what is wrong
//   { id, version, title, instructions, unit, steps, labels, questions, images }
import { readLabel, SHAPES } from "../extensions/own-annotations.js";
import { readKey, readSegmentLabel } from "../config/schema.js";

/** The shape of a label that is painted: pixels, on each image at most one of a label. */
export const MASK = "mask";
/** What is finished one after the other: each image, each frame of it, each series, or the study as a whole. */
export const UNITS = Object.freeze(["image", "frame", "series", "study"]);
export const QUESTION_TYPES = Object.freeze(["choice", "choices", "text", "number"]);
// Told apart by most people, on grey images too.
export const COLORS = ["#4fc3f7", "#ffb74d", "#81c784", "#f06292", "#ba68c8", "#fff176", "#4db6ac", "#ff8a65", "#90a4ae"];

function need(right, what) {
  if (!right) throw new TypeError(`task: ${what}`);
}
const isText = (value) => typeof value === "string" && value.trim() !== "";
const isCount = (value) => Number.isInteger(value) && value >= 0;
const textOr = (value, none, what) => {
  need(value === undefined || value === null || typeof value === "string", `${what} must be text`);
  return value || none;
};
const listOr = (value, what) => {
  need(value === undefined || value === null || Array.isArray(value), `${what} must be a list`);
  return value || [];
};
function unique(list, what) {
  const seen = new Set();
  for (const { id } of list) {
    need(!(id in {}), `"${id}" can't be an id`); // of every object: "constructor"
    need(!seen.has(id), `there are two ${what} "${id}"`);
    seen.add(id);
  }
  return Object.freeze(list.map(Object.freeze));
}

function readLabelKind(given, i) {
  need(given && isText(given.id), "each label needs an id");
  const what = `label "${given.id}"`;
  const { id, shape = "rect", min = 0, max = null } = given;
  const name = given.name === undefined ? id : given.name;
  const isMask = shape === MASK;
  need(isMask || Object.hasOwn(SHAPES, shape), `${what}: shape must be one of ${[...Object.keys(SHAPES), MASK].join(", ")}`);
  need(isCount(min) && (max === null || (isCount(max) && max >= min && max > 0)), `${what}: min and max are counts, max not below min`);
  // All that is painted of it on an image is one mask, whatever its parts.
  need(!isMask || (min <= 1 && max === null), `${what}: of a mask min is 0 or 1, and there is no max`);
  const own = given.shortcut === undefined && i < 9 ? String(i + 1) : given.shortcut || null;
  need(own === null || readKey(own), `${what}: "${own}" is no key`);
  // The viewer's own check of a name and a colour.
  const { color, ...label } = readLabel({ id, name, color: given.color || COLORS[i % COLORS.length] });
  if (isMask) {
    const { type, category, anatomicRegion, laterality } = given;
    const coded = readSegmentLabel({ ...label, color, type, category, anatomicRegion, laterality }, what, (problem) => need(false, problem));
    Object.assign(label, coded);
  }
  return { ...label, color, shape, shortcut: own, min, max, description: textOr(given.description, "", `${what}: description`) };
}

function readOption(given, what) {
  const option = typeof given === "string" || typeof given === "number" ? { value: given, name: String(given) } : given;
  need(option && (isText(option.value) || Number.isFinite(option.value)), `${what}: an option needs a value`);
  return Object.freeze({ value: option.value, name: isText(option.name) ? option.name : String(option.value) });
}

function readQuestion(given) {
  need(given && isText(given.id) && isText(given.text), "each question needs an id and a text");
  const what = `question "${given.id}"`;
  const { id, text, type = "choice", required = true, min = null, max = null, when = null } = given;
  need(QUESTION_TYPES.includes(type), `${what}: type must be one of ${QUESTION_TYPES.join(", ")}`);
  const options = listOr(given.options, `${what}: options`).map((option) => readOption(option, what));
  const isChoice = type === "choice" || type === "choices";
  need(!isChoice || options.length > 1, `${what}: it needs two options or more`);
  need([min, max].every((n) => n === null || Number.isFinite(n)), `${what}: min and max must be numbers`);
  need(min === null || max === null || min <= max, `${what}: max is below min`);
  need(when === null || (isText(when.question) && when.is !== undefined), `${what}: when must be { question, is }`);
  return { id, text, type, options: Object.freeze(isChoice ? options : []), required: !!required, min, max, unit: textOr(given.unit, "", `${what}: unit`), when: when && Object.freeze({ question: when.question, is: when.is }) };
}

function readStep(given, i, labels, questions) {
  const step = typeof given === "string" ? { text: given } : given;
  need(step && (isText(step.text) || isText(step.title)), `step ${i + 1} needs a title or a text`);
  const known = (list, all, what) =>
    Object.freeze(listOr(list, `step ${i + 1}: ${what}s`).map((id) => (need(all.some((one) => one.id === id), `step ${i + 1}: there is no ${what} "${id}"`), id)));
  return Object.freeze({
    title: textOr(step.title, "", `step ${i + 1}: title`),
    text: textOr(step.text, "", `step ${i + 1}: text`),
    labels: known(step.labels, labels, "label"),
    questions: known(step.questions, questions, "question"),
  });
}

export function readTask(given) {
  need(given && typeof given === "object", "it must be an object");
  const { id, unit = "image", images = {} } = given;
  need(isText(id), "it needs an id");
  need(UNITS.includes(unit), `unit must be one of ${UNITS.join(", ")}`);
  const labels = unique(listOr(given.labels, "labels").map(readLabelKind), "labels");
  const questions = unique(listOr(given.questions, "questions").map(readQuestion), "questions");
  need(labels.length || questions.length, "it needs labels, questions or both");
  questions.forEach(({ id: own, when }, i) => {
    if (when) need(questions.slice(0, i).some((q) => q.id === when.question), `question "${own}": when must name a question before it`);
  });
  const modalities = listOr(images.modalities, "images.modalities");
  need(images.filter === undefined || typeof images.filter === "function", "images.filter must be a function");
  return Object.freeze({
    id,
    version: given.version === undefined ? null : String(given.version),
    title: textOr(given.title, id, "title"),
    instructions: textOr(given.instructions, "", "instructions"),
    unit,
    labels,
    questions,
    steps: Object.freeze(listOr(given.steps, "steps").map((step, i) => readStep(step, i, labels, questions))),
    images: Object.freeze({ modalities: Object.freeze([...modalities]), filter: images.filter || null }),
  });
}

/** Whether a question is asked, by the answers there are. */
export function isAsked(question, valueOf) {
  if (!question.when) return true;
  const value = valueOf(question.when.question);
  const wanted = [question.when.is].flat();
  return [value].flat().some((one) => one !== null && one !== undefined && wanted.includes(one));
}

/** The value as the question takes it, or undefined: it is none of its answers. */
export function readAnswer({ type, options, min, max }, value) {
  const optionOf = (one) => options.find((option) => option.value === one || String(option.value) === String(one));
  if (type === "choice") return optionOf(value)?.value;
  if (type === "choices") {
    if (!Array.isArray(value)) return undefined;
    const found = value.map(optionOf);
    return found.every(Boolean) ? options.filter((option) => found.includes(option)).map((option) => option.value) : undefined;
  }
  if (type === "text") return typeof value === "string" ? value.slice(0, 4000) : undefined;
  const number = typeof value === "number" ? value : isText(value) ? Number(value) : NaN;
  return Number.isFinite(number) && (min === null || number >= min) && (max === null || number <= max) ? number : undefined;
}
