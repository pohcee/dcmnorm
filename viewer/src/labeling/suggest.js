// Labels from a model (docs/viewer.md "Labeling"): what is asked of it for a task, and what is made of its answer. The asking
// itself is dcmnorm-viewer/model's.
//
//   askFor(task, { instructions, name }) -> { kind, instructions, input, schema }     of runModel
//   readLabels(answer, images, task) -> [{ sop, frame, labels: [{ label, type, points, confidence?, note? }], answers, refused }]
//     images: those that were sent, { id, image, width, height, columns, rows, region? }. The answer's points are in pixels of the picture
//     that was sent; these are in pixels of the image. Of a label that is painted it is `mask` (mask.js), all of a label on an
//     image in one, and "png" has to be read before (decodePngs). What doesn't fit the task or the picture is refused, and counted
//   sample(list, n) -> n of them, evenly spaced, the first and the last among them
import { readJson } from "../model/index.js";
import { joined, readMask } from "./mask.js";
import { MASK, readAnswer } from "./task.js";
import { SHAPES } from "../extensions/own-annotations.js";

const MOST = 200; // labels of one image
const OUTSIDE = 2; // px of the picture that a point may be over its edge
const AREAS = ["rect", "ellipse"];
const isAreaShape = (shape) => [...AREAS, "polygon", "freehand"].includes(shape);

const shapeText = (shape) => {
  if (shape === MASK) return '"polygons": [[[x, y], ...], ...], the outline of each of its parts, closely, with 3 or more points; a hole is an outline inside another';
  if (AREAS.includes(shape)) return '"box": [left, top, right, bottom]';
  const [least, most] = SHAPES[shape];
  return `"points": [[x, y], ...], ${least === most ? least : `${least} or more`} points${shape === "arrow" ? ", the tip first" : ""}`;
};

function answerText({ type, options, min, max, unit }) {
  if (type === "choice" || type === "choices") {
    const all = options.map(({ value, name }) => (String(value) === name ? JSON.stringify(value) : `${JSON.stringify(value)} (${name})`)).join(", ");
    return `${type === "choice" ? "one of" : "a list of any of"} ${all}`;
  }
  if (type === "text") return "text";
  const range = [min === null ? "" : `from ${min}`, max === null ? "" : `up to ${max}`].filter(Boolean).join(" ");
  return ["a number", range, unit && `in ${unit}`].filter(Boolean).join(" ");
}

export function askFor(task, { instructions = "" } = {}) {
  const { labels, questions } = task;
  const lines = [task.instructions, instructions].filter(Boolean);
  if (labels.length) {
    lines.push("Mark each of these that you see, with its label:");
    for (const { id, name, description, shape, max } of labels) {
      lines.push(`- ${JSON.stringify(id)}: ${name}${description ? `. ${description}` : ""}${max === null ? "" : ` At most ${max}.`} Give ${shapeText(shape)}.`);
    }
    lines.push("Positions are in pixels of the picture as you got it, x to the right and y down from its upper left corner.");
  }
  if (questions.length) {
    lines.push("Answer these questions, by id:");
    for (const question of questions) {
      const { when } = question;
      const only = when ? ` Only when ${JSON.stringify(when.question)} is ${[when.is].flat().map((v) => JSON.stringify(v)).join(" or ")}.` : "";
      lines.push(`- ${JSON.stringify(question.id)}: ${question.text} Answer with ${answerText(question)}.${only}`);
    }
  }
  lines.push('Answer with JSON alone, with one entry in "images" for each picture, by its id. Leave out what you do not see or cannot tell. "confidence" is from 0 to 1.');
  const input = {
    unit: task.unit,
    labels: labels.map(({ id, name, description, shape, min, max }) => ({ id, name, description, shape, min, max })),
    questions: questions.map(({ id, text, type, options, min, max, unit, when }) => ({ id, text, type, options, min, max, unit, when })),
  };
  return { kind: "labels", instructions: lines.join("\n"), input, schema: schemaOf(task) };
}

function schemaOf({ labels, questions }) {
  const confidence = { type: "number", minimum: 0, maximum: 1 };
  const numbers = (n) => ({ type: "array", items: { type: "number" }, minItems: n, maxItems: n });
  const values = {
    choice: ({ options }) => ({ enum: options.map(({ value }) => value) }),
    choices: ({ options }) => ({ type: "array", items: { enum: options.map(({ value }) => value) } }),
    text: () => ({ type: "string" }),
    number: () => ({ type: "number" }),
  };
  const answers = Object.fromEntries(
    questions.map((question) => [question.id, { type: "object", properties: { value: values[question.type](question), confidence }, required: ["value"] }]),
  );
  const label = {
    type: "object",
    properties: {
      label: { enum: labels.map(({ id }) => id) },
      box: numbers(4),
      points: { type: "array", items: numbers(2) },
      ...(labels.some(({ shape }) => shape === MASK) ? { polygons: { type: "array", items: { type: "array", items: numbers(2), minItems: 3 } } } : {}),
      confidence,
      note: { type: "string" },
    },
    required: ["label"],
  };
  const properties = {
    id: { type: "string" },
    ...(labels.length ? { labels: { type: "array", items: label } } : {}),
    ...(questions.length ? { answers: { type: "object", properties: answers } } : {}),
  };
  return { type: "object", properties: { images: { type: "array", items: { type: "object", properties, required: ["id"] } } }, required: ["images"] };
}

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);

// The shape's points on the picture, or null.
function pointsOf({ box, points }, shape) {
  let given = Array.isArray(points) && points.every(isPoint) ? points : null;
  const isBox = Array.isArray(box) && box.length === 4 && box.every(Number.isFinite);
  if (!given && isBox) {
    const [left, top, right, bottom] = box;
    given = AREAS.includes(shape) ? [[left, top], [right, bottom]] : [[left, top], [right, top], [right, bottom], [left, bottom]];
    if (!(right > left && bottom > top) || !["polygon", "freehand", ...AREAS].includes(shape)) return null;
  }
  if (!given) return null;
  if (AREAS.includes(shape) && given.length > 2) {
    const [xs, ys] = [0, 1].map((i) => given.map((p) => p[i]));
    given = [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]];
  }
  const [least, most] = SHAPES[shape];
  return given.length >= least && given.length <= most ? given : null;
}

function onImage(points, isArea, { width, height, columns, rows, region = [0, 0, columns, rows] }) {
  const [left, top, across, down] = region;
  const inside = points.every(([x, y]) => x >= -OUTSIDE && y >= -OUTSIDE && x <= width + OUTSIDE && y <= height + OUTSIDE);
  if (!inside) return null;
  const to = (value, size, from, whole) => Math.round((from + Math.min(Math.max(value / size, 0), 1) * whole) * 100) / 100;
  const at = points.map(([x, y]) => [to(x, width, left, across), to(y, height, top, down)]);
  // Beside the picture, or on its very edge: nothing is left of it.
  const isFlat = (i) => at.every((p) => p[i] === at[0][i]);
  if (isFlat(0) && isFlat(1)) return null;
  if (isArea && (isFlat(0) || isFlat(1))) return null;
  // Less than a pixel of the picture: nothing that was seen on it (or places from 0 to 1, which weren't asked for).
  const span = (i, size) => Math.max(...points.map((p) => p[i])) - Math.min(...points.map((p) => p[i])) >= (size > 1 ? 1 : 0);
  return span(0, width) || span(1, height) ? at : null;
}

const confidenceOf = (value) => (Number.isFinite(value) && value >= 0 && value <= 1 ? { confidence: value } : {});

function answersOf(given, task) {
  const answers = {};
  let refused = 0;
  for (const [id, said] of Object.entries(given && typeof given === "object" ? given : {})) {
    const question = task.questions.find((one) => one.id === id);
    const isWhole = said && typeof said === "object" && !Array.isArray(said);
    const raw = isWhole ? said.value : said;
    if (raw === null || raw === undefined) continue;
    const value = question && readAnswer(question, raw);
    if (value === undefined) refused += 1;
    else answers[id] = { value, ...confidenceOf(isWhole ? said.confidence : undefined) };
  }
  return { answers, refused };
}

// A mask on the image, or null: there is none, or it doesn't fit.
function maskOf(one, sent) {
  if (sent.image.slide) return null; // pictures are sent of images, not of slides
  try {
    return readMask(one, sent);
  } catch {
    return null;
  }
}

export function readLabels(answer, images, task) {
  const said = readJson(answer);
  if (!said || typeof said !== "object" || !Array.isArray(said.images)) throw new Error('the answer has no list "images"');
  return images.map((sent) => {
    const entries = said.images.filter((one) => one && one.id === sent.id);
    let refused = 0;
    const labels = [];
    for (const one of entries.flatMap((entry) => (Array.isArray(entry.labels) ? entry.labels : []))) {
      const kind = one && task.labels.find(({ id }) => id === one.label);
      const about = { ...confidenceOf(one && one.confidence), ...(one && typeof one.note === "string" && one.note ? { note: one.note.slice(0, 500) } : {}) };
      if (kind && kind.shape === MASK) {
        const mask = maskOf(one, sent);
        const before = mask && labels.find((label) => label.label === kind.id);
        if (!mask) refused += 1;
        else if (!before) labels.push({ label: kind.id, type: MASK, mask, ...about });
        else {
          // As sure as of the part it is least sure of.
          const sure = [before.confidence, about.confidence].filter((c) => c !== undefined);
          Object.assign(before, { mask: joined(before.mask, mask) }, sure.length ? { confidence: Math.min(...sure) } : {}, !before.note && about.note ? { note: about.note } : {});
        }
        continue;
      }
      const found = kind && labels.length < MOST ? pointsOf(one, kind.shape) : null;
      const points = found && onImage(found, isAreaShape(kind.shape), sent);
      if (!points) refused += 1;
      else labels.push({ label: kind.id, type: kind.shape, points, ...about });
    }
    const read = answersOf(Object.assign({}, ...entries.map((entry) => entry.answers)), task);
    return { sop: sent.image.sop, frame: sent.image.frame || 1, labels, answers: read.answers, refused: refused + read.refused };
  });
}

export function sample(list, n) {
  if (list.length <= n) return list;
  if (n === 1) return [list[Math.floor(list.length / 2)]];
  return Array.from({ length: n }, (_, i) => list[Math.round((i * (list.length - 1)) / (n - 1))]);
}
