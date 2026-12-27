// The extension of labeling(): keeps the work (work.js), the marks on the images and what the panel shows (panel.js) in step,
// gives the reader the tool of the label that is chosen, asks the model, and has the result kept by the host.
//
// The marks are the extension's own annotations (src/extensions/own-annotations.js). The work is what counts: a mark is drawn for
// each label that isn't refused, and what the reader draws, moves or deletes comes back from the list of annotations. What is painted
// goes the same way over segments: masks.js.
import { framesOf, readJson, runModel } from "../model/index.js";
import { createMasks, segmentLabel } from "./masks.js";
import { decodePngs, middleOf } from "./mask.js";
import { createPanel } from "./panel.js";
import { askFor, readLabels, sample } from "./suggest.js";
import { MASK } from "./task.js";
import { createWork, isSlide } from "./work.js";
import "../viewer/i18n.js";

const { t, tn } = globalThis.DVI18n;

export const EXTENSION_ID = "dcmnorm.labeling";
const SAVE_MS = 800;
const LEAVE_MS = 4000; // of the 5 s an extension has to say whether the study can be left
const LOOK_MS = 3000; // how often it looks whether more images came
const PER_ITEM = 12; // pictures of a series, a study or a cine
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** The tools that paint a mask, the first unless the reader took another. */
export const MASK_TOOLS = Object.freeze(["segment-brush", "segment-eraser", "segment-freehand", "segment-polygon", "segment-grow"]);
const textOf = (error) => (error && error.message ? error.message : String(error));

export function createLabeler({ task, load, save, submit, model }) {
  const leaving = new Map(); // study -> what its last opening is still saving
  const listeners = { changed: new Set(), submitted: new Set() };
  let api = null; // { session, signal } while the extension runs
  let open = null; // the open study's, below
  let panel = null;

  function tellHost(event) {
    if (!listeners[event].size) return;
    for (const listener of [...listeners[event]]) {
      try {
        listener(open.work.toJson());
      } catch (error) {
        console.error(`[labeling] a listener of "${event}" failed:`, error);
      }
    }
  }

  // ---- the study ----

  async function start(study) {
    if (open) open.end.abort();
    const mine = {
      study,
      work: createWork(task, study),
      end: new AbortController(),
      state: "loading", // "ready", "failed"
      drawn: new Map(), // id -> its points as they were read last
      current: null,
      tool: null, // the label whose tool the reader has
      maskTool: MASK_TOOLS[0], // the last one of those that paint
      masks: null, // the painted labels (masks.js), of a task that has some
      message: null, // { text, isProblem }
      changes: 0, kept: 0, saving: null, saveProblem: "", timer: null,
      submitted: false, submitting: false,
      moving: null, // on the way to another item
      asking: null, // { progress, stop }
    };
    open = mine;
    mine.work.setImages(api.session.images.list());
    if (hasMasks) {
      mine.masks = createMasks({
        session: api.session, task, work: mine.work, owner: EXTENSION_ID,
        isOn: () => open === mine,
        onRead: readMask,
        onAway: () => say(t("This image is not part of the task."), true),
        onProblem: (error) => say(t("A mask could not be shown: {problem}", { problem: textOf(error) }), true),
      });
      mine.masks.fresh();
      api.session.on("segmentations-changed", ({ changes }) => open === mine && mine.state === "ready" && readMasks(mine, changes));
    }
    api.session.on("annotations-changed", () => open === mine && readMarks());
    api.session.on("view-changed", () => open === mine && follow());
    api.session.on("tool-changed", () => open === mine && readTool());
    const look = setInterval(() => open === mine && lookAgain(), LOOK_MS);
    mine.end.signal.addEventListener("abort", () => {
      clearInterval(look);
      clearTimeout(mine.timer);
    });
    await restore(mine);
  }

  async function restore(mine) {
    mine.state = "loading";
    mine.message = null;
    show();
    try {
      // An older save that comes in after a newer one would take its place.
      await leaving.get(mine.study);
      if (open !== mine) return;
      const kept = load ? await load({ studyUid: mine.study }) : null;
      if (open !== mine) return;
      if (kept) mine.work.restore(kept);
      mine.state = "ready";
    } catch (error) {
      if (open !== mine) return;
      // Nothing is kept from here on: it would replace what is there.
      mine.state = "failed";
      mine.message = { text: t("The labels could not be loaded: {problem}", { problem: textOf(error) }), isProblem: true };
    }
    draw();
    follow();
    // Where the reader left off.
    const { done, skipped, todo } = mine.work.progress();
    if (done + skipped > 0 && todo > 0 && !(mine.current && mine.current.status === "todo")) goTo(nextToDo().key);
    show();
    if (mine.state === "ready" && model && model.auto && mine.work.items.some(isToAsk)) suggest("all");
  }

  function lookAgain() {
    const now = api.session.images.list();
    const sign = now.map(({ sop, frames, here }) => [sop, frames, here]);
    if (same(sign, open.sign)) return;
    open.sign = sign;
    open.work.setImages(now);
    draw(true);
    follow();
    show();
  }

  // ---- marks ----

  const kindOf = (id) => task.labels.find((kind) => kind.id === id);
  function styleOf({ label, state, confidence }) {
    const { id, name, color } = kindOf(label);
    const isOpen = state === "suggested";
    const sure = isOpen && confidence !== undefined ? ` ${Math.round(confidence * 100)}%` : "";
    return { id, name: isOpen ? `${name}?${sure}` : name, color, dashed: isOpen, values: false };
  }

  const marks = () => new Map(api.session.annotations.list().filter((a) => a.extension === EXTENSION_ID).map((a) => [a.id, a]));

  // A mark for each label that has none; one that is there already (the study was open before) is taken over.
  function draw(isRetry = false) {
    if (open.state !== "ready") return;
    if (open.masks) open.masks.draw(isRetry);
    const there = marks();
    for (const item of open.work.items) {
      for (const label of item.labels) {
        if (label.type === MASK || label.state === "rejected" || open.drawn.has(label.id)) continue;
        const { id, type, sop, frame, points } = label;
        const mark = { points, label: styleOf(label) };
        const isThere = there.has(id) ? api.session.annotations.update(id, mark) : api.session.annotations.add({ id, type, sop, frame, ...mark });
        if (isThere) open.drawn.set(id, points);
      }
    }
    for (const id of there.keys()) if (!open.drawn.has(id) && !open.work.labelOf(id)) api.session.annotations.remove(id);
  }

  function restyle(label) {
    if (label.type === MASK) open.masks.dash();
    else if (open.drawn.has(label.id)) api.session.annotations.update(label.id, { label: styleOf(label) });
  }
  function erase(id) {
    if (open.work.labelOf(id)?.label.type === MASK) return void open.masks.erase({ id });
    open.drawn.delete(id);
    api.session.annotations.remove(id);
  }

  // What the reader did on the images.
  function readMarks() {
    if (open.state !== "ready") return;
    const { work, drawn } = open;
    const now = marks();
    let isChanged = false;
    for (const id of [...drawn.keys()]) {
      if (now.has(id)) continue;
      drawn.delete(id);
      work.dropLabel(id);
      isChanged = true;
    }
    for (const [id, mark] of now) {
      const { made: points, sop, type } = mark;
      const frame = mark.frame || 1;
      if (!points) continue;
      if (!drawn.has(id)) {
        const kind = mark.label && kindOf(mark.label.id);
        const item = work.itemOf({ series: mark.series, sop, frame });
        if (!kind || !item) {
          api.session.annotations.remove(id);
          say(t("This image is not part of the task."), true);
          continue;
        }
        drawn.set(id, points);
        work.addLabel(item, { id, label: kind.id, type, sop, frame, points });
        api.session.annotations.update(id, { label: styleOf({ label: kind.id, state: "accepted" }) });
        open.current = item;
        if (isFull(kind)) giveToolBack();
        isChanged = true;
      } else if (!same(drawn.get(id), points)) {
        drawn.set(id, points);
        const was = work.labelOf(id).label.state;
        work.changeLabel(id, { points });
        const { label } = work.labelOf(id);
        if (label.state !== was) restyle(label);
        isChanged = true;
      }
    }
    if (isChanged) changed();
  }

  // ---- masks ----

  async function readMasks(mine, changes) {
    if ((await mine.masks.changed(changes)) && open === mine) changed();
  }

  // What the reader painted, or left, on one image. -> the id of a new label
  function readMask({ kind, label, item, sop, frame, mask }) {
    const { work } = open;
    if (label) {
      if (mask) work.changeLabel(label.id, { mask });
      else work.dropLabel(label.id);
      return label.id;
    }
    // A model's that was refused, and is back as it was (undone).
    const back = item.labels.find((one) => one.label === kind.id && one.state === "rejected" && one.sop === sop && one.frame === frame && same(one.mask, mask));
    if (back) {
      work.accept(back.id);
      return back.id;
    }
    const id = newId();
    work.addLabel(item, { id, label: kind.id, type: MASK, sop, frame, mask });
    return id;
  }

  // ---- the tool ----

  const isFull = (kind) =>
    kind.max !== null && !!open.current && open.current.labels.filter((one) => one.label === kind.id && one.state === "accepted").length >= kind.max;

  function choose(kind) {
    if (!isReady()) return;
    if (open.tool === kind.id) return giveToolBack();
    if (!open.current) return say(t("This image is not part of the task."), true);
    if (isFull(kind)) return say(tn("{label}: no more than {n} here.", "{label}: no more than {n} here.", kind.max, { label: kind.name }), true);
    take(kind);
  }
  const isMask = ({ shape }) => shape === MASK;
  const hasMasks = task.labels.some(isMask);
  function take(kind) {
    const { id, name, color, shape } = kind;
    const has = isMask(kind)
      ? api.session.tools.use(open.maskTool, { label: segmentLabel(kind), keep: false })
      : api.session.tools.use(shape, { label: { id, name, color, values: false } });
    if (!has) say(t("Labels can't be drawn on what this pane shows."), true);
    readTool();
  }
  function useMaskTool(name) {
    const kind = open && open.tool && kindOf(open.tool);
    if (!isReady() || !kind || !isMask(kind)) return;
    open.maskTool = name;
    take(kind);
  }
  // Shows masks of one label: the one of the image that is shown, or the middle one.
  async function lookAt(ids) {
    const mine = open;
    const labels = ids.map((id) => mine.work.labelOf(id)?.label).filter(Boolean);
    const { sop, frame } = api.session.view.state() || {};
    const label = labels.find((one) => one.sop === sop && one.frame === (frame || 1)) || labels[Math.floor(labels.length / 2)];
    const image = label && mine.work.imageOf(label.sop);
    if (!image) return;
    if (label.mask.tiles) {
      const ref = mine.masks.refOf(label.id);
      if (!ref || !(await api.session.segmentations.goTo(ref)) || open !== mine || !isReady()) return;
      take(kindOf(label.label));
      if (mine.masks.refOf(label.id)) api.session.segmentations.setActive(ref); // it is this one that the brush goes on with
      return;
    }
    const shown = await api.session.view.open({ study: mine.study, series: image.series, sop: label.sop, ...(image.frames > 1 ? { frame: label.frame } : {}) });
    if (shown && open === mine && isReady()) take(kindOf(label.label));
  }
  // Shows a mark. A mark can be moved while there is a drawing tool: it gets its label's.
  async function look(id) {
    const mine = open;
    const found = mine.work.labelOf(id);
    const shown = found && (await api.session.view.open({ measurement: id }));
    if (shown && open === mine && isReady()) take(kindOf(found.label.label));
  }
  function giveToolBack() {
    api.session.tools.use(null);
    readTool();
  }
  function readTool() {
    const now = api.session.tools.current();
    const paints = !!now && MASK_TOOLS.includes(now.tool);
    if (paints && now.extension !== EXTENSION_ID && hasMasks && isReady()) {
      // From the toolbar, or by its key: it paints a label of the task, the one before or the first.
      open.maskTool = now.tool;
      const last = kindOf(open.lastMask);
      return void take(last || task.labels.find(isMask));
    }
    if (paints && now.tool !== open.maskTool) {
      open.maskTool = now.tool;
      show();
    }
    const id = now && now.extension === EXTENSION_ID && now.label ? now.label.id : null;
    if (id === open.tool) return;
    open.tool = id;
    if (id && isMask(kindOf(id))) open.lastMask = id;
    show();
  }

  // ---- from item to item ----

  // The item is the one of the image that is shown: scrolling moves on, too.
  function follow() {
    const { sop, series, frame } = api.session.view.state() || {};
    if (!series || (!sop && task.unit !== "study")) return; // a plane, an empty pane
    const item = open.work.itemOf({ sop, series, frame: frame || 1 });
    if (item === open.current) return;
    open.current = item;
    if (open.state !== "failed") open.message = null;
    show();
  }

  async function goTo(key) {
    if (!open) return false;
    const item = open.work.items.find((one) => one.key === key);
    if (!item) return false;
    const mine = open;
    const move = (mine.moving = {});
    mine.message = null;
    const { series, sop, frame } = item.first;
    let shown = false;
    try {
      shown = await api.session.view.open({ study: mine.study, series, sop, frame });
    } finally {
      if (mine.moving === move) mine.moving = null;
    }
    if (open !== mine || mine.moving) return false; // the reader was sent on, somewhere else
    follow();
    if (!shown) say(t("The image could not be shown."), true);
    return shown;
  }

  // On the way to another image nothing is taken: what is shown and what it would be kept with may be two.
  const isReady = () => !!open && open.state === "ready" && !open.submitting && !open.moving;
  function nextToDo() {
    const { items } = open.work;
    const at = items.indexOf(open.current);
    return [...items.slice(at + 1), ...items.slice(0, at + 1)].find((item) => item.status === "todo") || null;
  }

  // What was painted a moment ago is on its way to the work.
  async function settled(mine) {
    if (mine.masks) await mine.masks.settled();
    return open === mine;
  }

  async function finish(status) {
    if (!isReady() || !open.current) return;
    const item = open.current;
    if (open.masks && (!(await settled(open)) || !isReady() || open.current !== item)) return;
    const { work, current } = open;
    if (!work.setStatus(current, status)) {
      say(leftText(work.missing(current)), true);
      return;
    }
    open.message = null;
    const next = nextToDo();
    changed();
    if (next) goTo(next.key);
    else say(submit ? t("Everything is done. Look it over and submit it.") : t("Everything is done."), false);
  }

  function back() {
    if (!open) return;
    const { items } = open.work;
    const at = items.indexOf(open.current);
    if (at > 0) goTo(items[at - 1].key);
  }

  function leftText(left) {
    const texts = left.map((one) => {
      if (one.kind === "question") return t("Answer: {question}", { question: one.question.text });
      if (one.kind === "suggestion") return tn("Accept or reject {n} suggestion.", "Accept or reject {n} suggestions.", one.count);
      if (one.allowed !== undefined) return tn("{label}: no more than {n} here.", "{label}: no more than {n} here.", one.allowed, { label: one.label.name });
      return tn("{label}: at least {n} is needed.", "{label}: at least {n} are needed.", one.needed, { label: one.label.name });
    });
    return texts.join("\n");
  }

  // ---- what the reader decides ----

  function edit(fn) {
    if (!isReady()) return;
    fn(open.work);
    changed();
  }
  // One, or the masks of one label.
  const accept = (ids) =>
    edit((work) => {
      for (const id of [ids].flat()) {
        work.accept(id);
        restyle(work.labelOf(id).label);
      }
    });
  const drop = (ids) =>
    edit((work) => {
      for (const id of [ids].flat()) {
        erase(id);
        work.dropLabel(id);
      }
    });
  const acceptAll = () =>
    open && open.current && edit((work) => {
      const { labels, questions } = work.openOf(open.current);
      for (const label of labels) {
        work.accept(label.id);
        restyle(label);
      }
      for (const { id } of questions) work.confirm(open.current, id);
    });
  const answer = (id, value) => open && open.current && edit((work) => (value === null ? work.clearAnswer(open.current, id) : work.answer(open.current, id, value)));
  const confirm = (id) => open && open.current && edit((work) => work.confirm(open.current, id));
  const note = (text) => open && open.current && edit((work) => work.setNote(open.current, text));

  // ---- the model ----

  const isToAsk = (item) => item.status === "todo" && !item.asked && !isSlide(item); // of a slide a part is asked about
  let made = 0;
  const newId = () => `label-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${(made += 1)}`;

  // One item's suggestions, in pixels of the image. -> how many of each it took
  function put(item, { sop, frame = 1, labels = [], answers = {} }, by, state) {
    const took = { labels: 0, answers: 0 };
    for (const { label, points, mask, confidence, note: why } of labels) {
      const kind = kindOf(label);
      // One mask of a label on an image: the reader's stands. A slide has one for each part that was looked at.
      if (mask && !mask.tiles && item.labels.some((one) => one.label === label && one.state !== "rejected" && one.sop === sop && one.frame === frame)) continue;
      const id = newId();
      open.work.addLabel(item, {
        id, label, type: kind.shape, sop, frame, ...(mask ? { mask } : { points }), source: "model", state,
        ...(by ? { by } : {}), ...(confidence === undefined ? {} : { confidence }), ...(why ? { note: why } : {}),
      });
      took.labels += 1;
    }
    for (const [id, said] of Object.entries(answers)) {
      const there = item.answers[id];
      if (there && there.state === "accepted") continue; // the reader's stands
      const { value, confidence } = said;
      if (open.work.answer(item, id, value, { source: "model", state, confidence, by })) took.answers += 1;
    }
    return took;
  }

  // What was suggested before and not looked at goes: there is a new answer.
  // Of a part of a slide only the labels whose middle is in it.
  function clearOpen(item, part = null) {
    const isIn = ({ sop, points: given, mask }) => {
      const points = mask ? [middleOf(mask, part)] : given;
      return sop === part.sop && [0, 1].every((i) => {
        const all = points.map((p) => p[i]);
        const middle = (Math.min(...all) + Math.max(...all)) / 2;
        return middle >= part.region[i] && middle <= part.region[i] + part.region[i + 2];
      });
    };
    const found = open.work.openOf(item);
    const labels = part ? found.labels.filter(isIn) : found.labels;
    const questions = part ? [] : found.questions;
    for (const { id } of labels) erase(id);
    item.labels = item.labels.filter((label) => !labels.includes(label));
    for (const { id } of questions) open.work.clearAnswer(item, id);
  }

  // "view", or { sop?, region, focalPlane?, opticalPath? }: the part of a slide as an image to be sent, or null
  function partOf(which) {
    const state = api.session.view.state();
    const seen = state && state.region ? { sop: state.sop, region: state.region, focalPlane: state.view.slide.focalPlane, opticalPath: state.view.slide.opticalPath } : null;
    const given = which === "view" ? seen : { ...(seen ? { sop: seen.sop } : {}), ...which };
    const image = given && open.work.imageOf(given.sop);
    return image && image.slide ? { ...image, frame: 1, ...given } : null;
  }

  async function suggest(which = "all") {
    if (!model || !isReady() || open.asking) return null;
    const mine = open;
    const { work } = mine;
    const isPart = which === "view" || (!!which && typeof which === "object" && !Array.isArray(which));
    if (isPart && which !== "view" && !(Array.isArray(which.region) && which.region.length === 4 && which.region.every(Number.isFinite) && which.region[2] > 0 && which.region[3] > 0)) {
      throw new TypeError("labeling.suggest: region must be [x, y, width, height]");
    }
    const part = isPart && task.labels.length ? partOf(which) : null;
    const wanted =
      isPart ? [part && work.itemOf(part)].filter((item) => item && item.status === "todo")
      : which === "current" ? [mine.current].filter((item) => item && item.status === "todo")
      : which === "all" ? work.items.filter(isToAsk)
      : work.items.filter((item) => which.includes(item.key) && item.status === "todo");
    if (!wanted.length) {
      say(t("There is nothing left to ask about."), false);
      return null;
    }
    const stop = new AbortController();
    mine.asking = { stop, progress: null };
    mine.message = null;
    const { batch = 1, perItem = PER_ITEM, send, name = "", version = "", instructions, apply = "suggest", ...options } = model;
    const by = [name, version].filter(Boolean).join(" ") || null;
    const all = part ? [part] : framesOf(api.session.images.list());
    const ofItem = new Map(wanted.map((item) => [item, []]));
    for (const image of all) {
      const item = work.itemOf(image);
      if (ofItem.has(item)) ofItem.get(item).push(image);
    }
    // One item in a request where it is more than one picture, else as many as the host says.
    const lists = [...ofItem.values()].filter((images) => images.length);
    const isWhole = lists.some((images) => images.length > 1);
    const images = isWhole ? lists.map((list) => sample(list, perItem)) : lists.flat();
    // The questions are about the whole of it.
    const asked = part ? { ...task, questions: [] } : task;
    const sum = { labels: 0, answers: 0, refused: 0 };
    const started = new Set();
    show();
    // Masks on a slide are of the level that the reader would paint at.
    const level = part && hasMasks ? await mine.masks.levelOf(part) : null;
    if (open !== mine) return null;
    const { failed, skipped, cancelled } = await runModel({
      ...options,
      ...askFor(asked, { instructions }),
      session: api.session,
      images,
      batch,
      partial: !isWhole,
      send,
      signal: AbortSignal.any([stop.signal, mine.end.signal, api.signal]),
      read: async (said, request) => ({ said: hasMasks ? await decodePngs(readJson(said)) : said, request }),
      onProgress(progress) {
        if (open !== mine) return;
        mine.asking = { stop, progress };
        show();
      },
      onResult({ images: sent, value }) {
        if (open !== mine) return;
        for (const read of readLabels(value.said, level ? sent.map((one) => ({ ...one, level })) : sent, asked)) {
          const { series } = sent.find(({ image }) => image.sop === read.sop).image;
          const item = work.itemOf({ series, sop: read.sop, frame: read.frame });
          if (!item || item.status !== "todo") continue; // the reader was faster
          if (!started.has(item)) clearOpen(item, part && { ...part, region: sent[0].region });
          started.add(item);
          item.asked = true;
          const took = put(item, read, by, apply === "accept" ? "accepted" : "suggested");
          sum.labels += took.labels;
          sum.answers += took.answers;
          sum.refused += read.refused;
        }
        draw();
        changed();
      },
    });
    if (open !== mine) return null;
    mine.asking = null;
    const count = (reason) => skipped.filter((one) => one.reason === reason).length;
    const lost = failed.reduce((n, { images: of }) => n + of.length, 0);
    const texts = [
      cancelled && t("Stopped."),
      tn("{n} label suggested.", "{n} labels suggested.", sum.labels),
      sum.answers > 0 && tn("{n} answer suggested.", "{n} answers suggested.", sum.answers),
      lost > 0 && tn("{n} image failed: {problem}", "{n} images failed: {problem}", lost, { problem: textOf(failed[0].error) }),
      sum.refused > 0 && tn("{n} answer did not fit the task and was left out.", "{n} answers did not fit the task and were left out.", sum.refused),
      count("burned-in") > 0 && tn("{n} image has text burned into it and was not sent.", "{n} images have text burned into them and were not sent.", count("burned-in")),
      skipped.length > count("burned-in") && tn("{n} other image was not sent or has changed.", "{n} other images were not sent or have changed.", skipped.length - count("burned-in")),
    ];
    say(texts.filter(Boolean).join("\n"), lost > 0);
    return { ...sum, failed, skipped, cancelled };
  }

  function stop() {
    if (open && open.asking) open.asking.stop.abort();
  }

  /** What was asked elsewhere, in pixels of the images. */
  function apply(list, { by = null, accept: isSure = false } = {}) {
    if (!Array.isArray(list)) throw new TypeError("labeling.apply: a list of { sop, labels, answers } must be given");
    if (!isReady()) return null;
    const { work } = open;
    const sum = { labels: 0, answers: 0, refused: 0 };
    const cleared = new Set();
    for (const { sop, frame = 1, labels = [], answers = {} } of list) {
      const image = work.imageOf(sop);
      const item = image && work.itemOf({ series: image.series, sop, frame });
      if (!item || item.status !== "todo" || frame > image.frames) {
        sum.refused += labels.length + Object.keys(answers).length;
        continue;
      }
      const { columns, rows } = image;
      const own = { id: "it", image, columns, rows, width: columns, height: rows };
      const [read] = readLabels({ images: [{ id: "it", labels, answers }] }, [own], task);
      if (!cleared.has(item)) clearOpen(item);
      cleared.add(item);
      item.asked = true;
      const took = put(item, { ...read, frame }, by, isSure ? "accepted" : "suggested");
      sum.labels += took.labels;
      sum.answers += took.answers;
      sum.refused += read.refused;
    }
    draw();
    changed();
    return sum;
  }

  // ---- kept by the host ----

  function changed() {
    // Something of it may be open again.
    const { work } = open;
    for (const item of work.items) if (item.status === "done" && work.missing(item).length) item.status = "todo";
    open.changes += 1;
    open.submitted = false;
    show();
    tellHost("changed");
    if (!save) return;
    clearTimeout(open.timer);
    open.timer = setTimeout(keep, SAVE_MS, open);
  }

  // One after the other, the last state last. -> whether everything is kept
  function keep(mine) {
    clearTimeout(mine.timer);
    if (mine.saving) return mine.saving;
    if (!save || mine.state !== "ready" || mine.kept === mine.changes) return Promise.resolve(mine.kept === mine.changes);
    mine.saving = Promise.resolve().then(async () => {
      try {
        while (mine.kept !== mine.changes) {
          const { changes } = mine;
          await save(mine.work.toJson());
          mine.kept = changes;
        }
        mine.saveProblem = "";
        return true;
      } catch (error) {
        mine.saveProblem = textOf(error);
        return false;
      } finally {
        mine.saving = null;
        if (open === mine) show();
      }
    });
    const { saving } = mine;
    leaving.set(mine.study, saving);
    saving.then(() => leaving.get(mine.study) === saving && leaving.delete(mine.study));
    show();
    return mine.saving;
  }

  // What is submitted may go elsewhere than what load() gives.
  const isKept = () => open.changes === 0 || (save ? open.kept === open.changes : open.submitted);
  async function leave() {
    if (open && open.masks) await Promise.race([settled(open), new Promise((resolve) => setTimeout(resolve, 500))]);
    if (!open || open.state !== "ready" || isKept()) return true;
    if (!save) return submit ? t("The labels of this study have not been submitted.") : true;
    const late = new Promise((resolve) => setTimeout(resolve, LEAVE_MS, false));
    return (await Promise.race([keep(open), late])) || t("The labels of this study have not been saved.");
  }

  async function send() {
    if (!submit || !isReady()) return;
    const mine = open;
    if (!(await settled(mine)) || !isReady() || mine.work.progress().todo > 0) return;
    mine.submitting = true;
    mine.message = null;
    giveToolBack();
    show();
    const { changes } = mine;
    let problem = "";
    try {
      if (save) await keep(mine);
      await submit(mine.work.toJson());
    } catch (error) {
      problem = t("The labels could not be submitted: {problem}", { problem: textOf(error) });
    }
    mine.submitting = false;
    if (open !== mine) return;
    mine.submitted = !problem && mine.changes === changes;
    say(problem || t("Submitted. Thank you."), !!problem);
    if (!problem) tellHost("submitted");
  }

  // ---- the panel ----

  function say(text, isProblem) {
    if (!open) return;
    open.message = { text, isProblem: !!isProblem };
    show();
  }

  let isShowing = false;
  function show() {
    if (!panel || isShowing) return;
    isShowing = true;
    queueMicrotask(() => {
      isShowing = false;
      if (panel && open) panel.show(open);
    });
  }

  const actions = {
    choose, useMaskTool, accept, drop, acceptAll, answer, confirm, note, back, suggest, stop, goTo,
    next: () => finish("done"),
    skip: () => finish("skipped"),
    submit: send,
    again: () => (open.state === "failed" ? restore(open) : keep(open)),
    look, lookAt,
    canSubmit: !!submit,
    model,
    isSaved: !!save,
    isKept,
  };

  function activate({ session, signal }) {
    api = { session, signal };
    const hasItem = () => isReady() && !!open.current;
    for (const kind of task.labels) {
      session.commands.register({ id: `label-${kind.id}`, title: kind.name, shortcut: kind.shortcut || undefined, when: hasItem, run: () => choose(kind) });
    }
    session.commands.register({ id: "next", title: t("Done, next"), shortcut: "N", when: hasItem, run: actions.next });
    session.commands.register({ id: "skip", title: t("Skip"), shortcut: "J", when: hasItem, run: actions.skip });
    session.commands.register({ id: "back", title: t("Back"), shortcut: "B", when: hasItem, run: back });
    if (model) session.commands.register({ id: "accept", title: t("Accept all here"), shortcut: "Y", when: hasItem, run: acceptAll });
    session.panels.add({
      id: "work",
      title: task.title,
      side: "right",
      resizable: true,
      mount(el) {
        panel = createPanel(el, task, actions);
        show();
      },
      unmount() {
        panel = null;
      },
    });
    session.badges.add({
      target: "series",
      text({ series }) {
        const of = open ? open.work.items.filter((item) => item.first.series === series) : [];
        return of.length && task.unit !== "study" ? `${of.filter((item) => item.status !== "todo").length}/${of.length}` : null;
      },
    });
    session.on("study-opened", ({ studyUid }) => start(studyUid));
    session.before("close", leave);
    session.before("change-study", leave);
    const hidden = () => document.visibilityState === "hidden" && open && keep(open);
    document.addEventListener("visibilitychange", hidden, { signal });
    signal.addEventListener("abort", () => {
      if (open) open.end.abort();
      open = api = panel = null;
    });
  }

  return {
    activate, suggest, stop, apply, goTo,
    result: () => (open && open.state === "ready" ? open.work.toJson() : null),
    progress: () => (open ? open.work.progress() : null),
    on(event, listener) {
      if (!Object.hasOwn(listeners, event) || typeof listener !== "function") throw new TypeError('labeling.on: "changed" or "submitted", and a function');
      listeners[event].add(listener);
      return () => listeners[event].delete(listener);
    },
  };
}
