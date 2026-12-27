// The work on one study: which items there are, the labels and answers of each, and whether it is finished. No page: panel.js
// shows it and session.js keeps it in step with the marks on the images.
//
//   createWork(task, study, { now }) -> work
//     setImages(images)          the study's images (session.images.list()): the items are made of them, in that order
//     items                      [{ key, series, sop, frame, frames, status, labels, answers, note }]
//     itemOf({ series, sop, frame })     the item an image belongs to, or null
//     addLabel(item, label), changeLabel(id, change), dropLabel(id), labelOf(id) -> { item, label } | null
//     answer(item, question, value, { source, confidence, state }), confirm(item, question), clearAnswer(item, question)
//     accept(id), reject(id), openOf(item)     suggestions that wait for the reader: { labels, questions }
//     missing(item)              what is left to do: [{ kind: "label" | "question" | "suggestion", ... }]
//     setStatus(item, status), setNote(item, note), progress(), toJson(), restore(json)
//
// A label: { id, label, type, sop, frame, points, columns, rows, source: "reader" | "model", state: "accepted" |
// "suggested" | "rejected", by?, confidence?, note?, edited? }. Points are [column, row] in pixels of the image, from the
// outer corner of its first pixel. A label that is painted has `mask` (mask.js) in place of points, and is one for each image: all
// that is painted there with it. What a model said and the reader refused is kept as "rejected": it says how good the model is.
import { isMask } from "./mask.js";
import { isAsked, MASK, readAnswer } from "./task.js";

export const RESULT_VERSION = 1;
const STATUSES = ["todo", "done", "skipped"];

/** Nothing but whole slides is in it. */
export const isSlide = ({ images, slides }) => images > 0 && slides === images;

const keyOf = (unit, study, { series, sop, frame }) =>
  unit === "study" ? study : unit === "series" ? series : unit === "image" ? sop : `${sop}#${frame || 1}`;

export function createWork(task, study, { now = () => new Date().toISOString() } = {}) {
  let items = [];
  let byKey = new Map();
  let images = [];
  let keptAway = []; // items of a result that was given back, whose images aren't here: they stay in the result

  const inTask = (image) => {
    const { modalities, filter } = task.images;
    return (!modalities.length || modalities.includes(image.modality)) && (!filter || !!filter({ ...image }));
  };

  const newItem = (key, { series, sop, frame, frames, description, number, modality }) => ({
    key,
    series: task.unit === "study" ? null : series,
    sop: task.unit === "image" || task.unit === "frame" ? sop : null,
    frame: task.unit === "frame" ? frame : null,
    frames: frames || 1,
    first: { series, sop, frame: frames > 1 ? frame : null },
    title: { description, number, modality },
    images: 0,
    slides: 0, // of the images
    status: "todo",
    asked: false, // a model was asked about it
    labels: [],
    answers: {},
    note: "",
  });

  function setImages(given) {
    images = given.filter(inTask);
    const before = byKey;
    byKey = new Map();
    for (const image of images) {
      const many = task.unit === "frame" && !image.slide ? image.frames : 1;
      for (let frame = 1; frame <= many; frame += 1) {
        const at = { ...image, frame };
        const key = keyOf(task.unit, study, at);
        if (!byKey.has(key)) {
          const item = before.get(key) || newItem(key, at);
          item.first = newItem(key, at).first; // the image it was made of may have gone
          item.images = item.slides = 0;
          byKey.set(key, item);
        }
        byKey.get(key).images += 1;
        if (image.slide) byKey.get(key).slides += 1;
      }
    }
    // One with work in it isn't dropped because its image went.
    for (const [key, item] of before) if (!byKey.has(key) && hasWork(item)) keptAway.push(saved(item));
    items = [...byKey.values()];
    const back = keptAway.filter((one) => byKey.has(one.key));
    if (back.length) {
      keptAway = keptAway.filter((one) => !byKey.has(one.key));
      back.forEach(fill);
    }
  }

  const hasWork = (item) => item.status !== "todo" || item.labels.length > 0 || Object.keys(item.answers).length > 0 || !!item.note;
  const imageOf = (sop) => images.find((image) => image.sop === sop) || null;
  const itemOf = (at) => (at && at.sop && !imageOf(at.sop) ? null : (at && byKey.get(keyOf(task.unit, study, at))) || null);

  function labelOf(id) {
    for (const item of items) {
      const label = item.labels.find((one) => one.id === id);
      if (label) return { item, label };
    }
    return null;
  }

  function addLabel(item, label) {
    const image = imageOf(label.sop);
    item.labels.push({ source: "reader", state: "accepted", ...(image ? { columns: image.columns, rows: image.rows } : {}), at: now(), ...label });
  }
  function changeLabel(id, change) {
    const found = labelOf(id);
    if (!found) return false;
    const { label } = found;
    Object.assign(label, change, { at: now() });
    // Whoever moves a suggestion, or paints on it, has looked at it.
    if (label.source === "model" && (change.points || change.mask)) Object.assign(label, { edited: true, state: "accepted" });
    return true;
  }
  function dropLabel(id) {
    const found = labelOf(id);
    if (!found) return;
    const { item, label } = found;
    if (label.source === "model") Object.assign(label, { state: "rejected", at: now() });
    else item.labels = item.labels.filter((one) => one !== label);
  }
  function setState(id, state) {
    const found = labelOf(id);
    if (found) Object.assign(found.label, { state, at: now() });
    return !!found;
  }

  const questionOf = (id) => task.questions.find((question) => question.id === id);
  // In their order: the answer to a question that isn't asked any more asks for nothing.
  function asked(item) {
    const is = [];
    const valueOf = (id) => (is.some((one) => one.id === id) && item.answers[id] ? item.answers[id].value : undefined);
    for (const question of task.questions) if (isAsked(question, valueOf)) is.push(question);
    return is;
  }

  function answer(item, id, given, { source = "reader", state = "accepted", confidence, by } = {}) {
    const question = questionOf(id);
    const value = question && readAnswer(question, given);
    if (value === undefined) return false;
    if (value === "" || (Array.isArray(value) && !value.length && source === "reader" && !question.required)) delete item.answers[id];
    else item.answers[id] = { value, source, state, ...(confidence === undefined ? {} : { confidence }), ...(by ? { by } : {}), at: now() };
    return true;
  }
  function confirm(item, id) {
    if (item.answers[id]) Object.assign(item.answers[id], { state: "accepted", at: now() });
  }

  const openOf = (item) => ({
    labels: item.labels.filter((label) => label.state === "suggested"),
    questions: asked(item).filter(({ id }) => item.answers[id] && item.answers[id].state === "suggested"),
  });

  function missing(item) {
    const left = [];
    for (const kind of task.labels) {
      const count = item.labels.filter((label) => label.label === kind.id && label.state === "accepted").length;
      if (count < kind.min) left.push({ kind: "label", label: kind, count, needed: kind.min });
      if (kind.max !== null && count > kind.max) left.push({ kind: "label", label: kind, count, allowed: kind.max });
    }
    for (const question of asked(item)) {
      const said = item.answers[question.id];
      if (question.required && !said) left.push({ kind: "question", question });
    }
    const open = openOf(item);
    const count = open.labels.length + open.questions.length;
    if (count) left.push({ kind: "suggestion", count });
    return left;
  }

  function setStatus(item, status) {
    if (!STATUSES.includes(status) || (status === "done" && missing(item).length)) return false;
    item.status = status;
    item.at = now();
    return true;
  }

  function progress() {
    const of = (status) => items.filter((item) => item.status === status).length;
    return { total: items.length, done: of("done"), skipped: of("skipped"), todo: of("todo") };
  }

  // An answer to a question that isn't asked any more isn't part of the result.
  function saved(item) {
    const { key, series, sop, frame, status, labels, note, at, asked: wasAsked } = item;
    const ids = asked(item).map(({ id }) => id);
    const answers = Object.fromEntries(ids.filter((id) => item.answers[id]).map((id) => [id, { ...item.answers[id] }]));
    return { key, series, sop, frame, status, labels: labels.map((label) => ({ ...label })), answers, note, ...(wasAsked ? { asked: true } : {}), ...(at ? { at } : {}) };
  }

  const toJson = () =>
    structuredClone({
      version: RESULT_VERSION,
      task: { id: task.id, version: task.version },
      study,
      unit: task.unit,
      progress: progress(),
      items: [...items.map(saved), ...keptAway],
    });

  function fill(one) {
    const item = byKey.get(one.key);
    const known = (label) => {
      const kind = label && typeof label.id === "string" && task.labels.find(({ id }) => id === label.label);
      if (!kind || (kind.shape === MASK) !== (label.type === MASK)) return false;
      return label.type === MASK ? isMask(label.mask) : Array.isArray(label.points);
    };
    item.status = STATUSES.includes(one.status) ? one.status : "todo";
    item.labels = (one.labels || []).filter(known).map((label) => ({ ...label }));
    item.answers = Object.fromEntries(
      Object.entries(one.answers || {}).flatMap(([id, said]) => {
        const value = questionOf(id) && said ? readAnswer(questionOf(id), said.value) : undefined;
        return value === undefined ? [] : [[id, { ...said, value }]];
      }),
    );
    item.note = typeof one.note === "string" ? one.note : "";
    item.asked = !!one.asked;
    if (one.at) item.at = one.at;
    // The task may ask for more than it did.
    if (item.status === "done" && missing(item).length) item.status = "todo";
  }

  function restore(json) {
    if (!json || json.version !== RESULT_VERSION || !Array.isArray(json.items)) throw new Error("what was loaded is no result of this version");
    if (json.study !== study) throw new Error("what was loaded is of another study");
    if (!json.task || json.task.id !== task.id || json.unit !== task.unit) throw new Error("what was loaded is of another task");
    const copies = structuredClone(json.items);
    keptAway = copies.filter((one) => !byKey.has(one.key));
    copies.filter((one) => byKey.has(one.key)).forEach(fill);
  }

  return {
    get items() {
      return items;
    },
    setImages, imageOf, itemOf, labelOf, addLabel, changeLabel, dropLabel, answer, confirm, openOf, missing, setStatus, progress, toJson, restore, asked,
    images: () => images,
    accept: (id) => setState(id, "accepted"),
    clearAnswer: (item, id) => void delete item.answers[id],
    setNote: (item, note) => void (item.note = String(note).slice(0, 4000)),
  };
}
