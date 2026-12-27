// The extension of reviewing(): the results of several labelers on the images, each in a colour of its own, and beside them where
// they differ. It shows and compares (compare.js), and changes nothing: the marks can't be moved or deleted, and nothing is kept.
import { compareResults } from "./compare.js";
import { h, partsOf } from "./panel.js";
import { putMasks } from "./masks.js";
import { COLORS, MASK } from "./task.js";
import { createWork } from "./work.js";
import "../viewer/i18n.js";

const { t } = globalThis.DVI18n;

export const REVIEW_ID = "dcmnorm.label-review";
const LOOK_MS = 3000; // how often it looks whether more images came
const textOf = (error) => (error && error.message ? error.message : String(error));

export function createReviewer({ task, load, overlap }) {
  let api = null;
  let open = null; // the open study's
  let panel = null;

  async function start(study) {
    if (open) open.end.abort();
    const mine = {
      study,
      work: createWork(task, study), // the items, in the order of the images
      end: new AbortController(),
      state: "loading", // "ready", "failed"
      problem: "",
      comparison: null,
      of: new Map(), // item's key -> what was said of it
      hidden: new Set(), // readers, by their place in the list
      current: null,
      drawn: new Set(),
      masks: Promise.resolve(), // on the way to the images, one after the other
      painted: new Map(), // reader, by their place in the list -> the ids of the segmentations with their masks
    };
    open = mine;
    mine.work.setImages(api.session.images.list());
    api.session.on("view-changed", () => open === mine && follow());
    const look = setInterval(() => open === mine && lookAgain(), LOOK_MS);
    mine.end.signal.addEventListener("abort", () => clearInterval(look));
    await read(mine);
  }

  async function read(mine) {
    mine.state = "loading";
    show();
    try {
      const given = await load({ studyUid: mine.study });
      if (open !== mine) return;
      const results = given || [];
      if (results.some((one) => one && one.result && one.result.study !== mine.study)) throw new Error("a result is of another study");
      mine.comparison = compareResults(task, results, { overlap });
      mine.of = new Map(mine.comparison.items.map((item) => [item.key, item]));
      mine.state = "ready";
    } catch (error) {
      if (open !== mine) return;
      mine.state = "failed";
      mine.problem = textOf(error);
    }
    draw();
    paint();
    follow();
    show();
  }

  function lookAgain() {
    const now = api.session.images.list();
    const sign = JSON.stringify(now.map(({ sop, frames, here }) => [sop, frames, here]));
    if (sign === open.sign) return;
    open.sign = sign;
    open.work.setImages(now);
    draw();
    if (open.state === "ready") paint(true);
    follow();
    show();
  }

  // ---- marks ----

  const colorOf = (i) => COLORS[i % COLORS.length];
  const nameOf = (id) => task.labels.find((kind) => kind.id === id).name;
  const markId = (i, id) => `review-${i}-${id}`; // two readers' marks may have one id: a model's

  function draw() {
    if (open.state !== "ready") return;
    const { drawn, hidden, comparison } = open;
    const wanted = new Map();
    for (const { labels } of comparison.items) {
      for (const { label, marks } of labels) {
        marks.forEach((mark, i) => {
          if (mark && mark.type !== MASK && !hidden.has(i)) wanted.set(markId(i, mark.id), { mark, label: { id: label, name: `${nameOf(label)}, ${comparison.readers[i]}`, color: colorOf(i), values: false } });
        });
      }
    }
    for (const id of drawn) {
      if (wanted.has(id)) continue;
      api.session.annotations.remove(id);
      drawn.delete(id);
    }
    const there = new Set(api.session.annotations.list().map(({ id }) => id));
    for (const [id, { mark: { type, sop, frame, points }, label }] of wanted) {
      if (there.has(id) || api.session.annotations.add({ id, type, sop, frame, points, label, readOnly: true })) drawn.add(id);
    }
  }

  // The masks of a reader, once: they are hidden and shown again.
  function paint(isRetry = false) {
    const mine = open;
    if (mine.state !== "ready") return;
    mine.masks = mine.masks.then(async () => {
      if (open !== mine) return;
      const { segmentations } = api.session;
      if (isRetry || !mine.painted.size) for (const { id } of segmentations.list().filter(({ extension }) => extension === REVIEW_ID)) await segmentations.remove({ segmentation: id });
      if (isRetry) mine.painted.clear();
      for (const [i] of mine.comparison.readers.entries()) {
        if (mine.painted.has(i)) continue;
        const ids = [];
        mine.painted.set(i, ids);
        const groups = new Map();
        for (const mark of mine.comparison.items.flatMap(({ labels }) => labels.map(({ marks }) => marks[i]))) {
          const image = mark && mark.type === MASK && mine.work.imageOf(mark.sop);
          if (!image) continue;
          const key = `${mark.label}/${image.series}`;
          if (!groups.has(key)) groups.set(key, { image, masks: [], label: { id: mark.label, name: `${nameOf(mark.label)}, ${mine.comparison.readers[i]}`.slice(0, 64), color: colorOf(i) } });
          groups.get(key).masks.push({ sop: mark.sop, frame: mark.frame || 1, mask: mark.mask });
        }
        for (const { image, masks, label } of groups.values()) {
          if (open !== mine) return;
          // A segmentation for each reader: where two have painted, both are seen.
          const before = new Set(segmentations.list().map(({ id }) => id));
          const list = () => segmentations.list().filter(({ id, extension }) => extension === REVIEW_ID && (ids.includes(id) || !before.has(id)));
          await putMasks(segmentations, { list, label, on: { study: image.study, series: image.series }, masks, title: mine.comparison.readers[i] });
          for (const { id } of list()) if (!ids.includes(id)) ids.push(id);
        }
      }
      for (const [i, ids] of mine.painted) for (const id of ids) segmentations.setVisible({ segmentation: id }, !mine.hidden.has(i));
    }).catch((error) => console.error("[labeling] the masks could not be shown:", error));
  }

  function toggle(i) {
    if (!open.hidden.delete(i)) open.hidden.add(i);
    draw();
    paint();
    show();
  }

  // ---- from item to item ----

  function follow() {
    const { sop, series, frame } = api.session.view.state() || {};
    if (!series || (!sop && task.unit !== "study")) return;
    const item = open.work.itemOf({ sop, series, frame: frame || 1 });
    if (item === open.current) return;
    open.current = item;
    show();
  }

  async function goTo(key) {
    const item = open && open.work.items.find((one) => one.key === key);
    if (!item) return false;
    const { series, sop, frame } = item.first;
    open.current = item;
    show();
    return api.session.view.open({ study: open.study, series, sop, frame });
  }

  const differs = (item) => !!open.of.get(item.key)?.differs;
  // The next one from here, round the end for a difference; -> its key or null
  function next(step, isWanted = null) {
    if (!open) return null;
    const { items } = open.work;
    const at = items.indexOf(open.current);
    if (!isWanted) return items[at + step]?.key ?? null;
    return [...items.slice(at + 1), ...items.slice(0, Math.max(at, 0))].find(isWanted)?.key ?? null;
  }
  const actions = {
    toggle, goTo, next, differs,
    look(i, { id, type, sop, frame }) {
      const image = type === MASK && open.work.imageOf(sop);
      return image ? api.session.view.open({ study: open.study, series: image.series, sop, ...(image.frames > 1 ? { frame } : {}) }) : api.session.view.open({ measurement: markId(i, id) });
    },
    again: () => read(open),
  };

  let isShowing = false;
  function show() {
    if (!panel || isShowing) return;
    isShowing = true;
    queueMicrotask(() => {
      isShowing = false;
      if (panel && open) panel.show(open);
    });
  }

  function activate({ session, signal }) {
    api = { session };
    const go = (key) => key !== null && goTo(key);
    session.commands.register({ id: "next", title: t("Next"), shortcut: "N", when: () => next(1) !== null, run: () => go(next(1)) });
    session.commands.register({ id: "back", title: t("Back"), shortcut: "B", when: () => next(-1) !== null, run: () => go(next(-1)) });
    session.commands.register({ id: "next-difference", title: t("Next difference"), shortcut: "J", when: () => next(1, differs) !== null, run: () => go(next(1, differs)) });
    session.panels.add({
      id: "review",
      title: task.title,
      side: "right",
      resizable: true,
      mount(el) {
        panel = createReviewPanel(el, task, actions, { colorOf, nameOf });
        show();
      },
      unmount() {
        panel = null;
      },
    });
    session.on("study-opened", ({ studyUid }) => start(studyUid));
    signal.addEventListener("abort", () => {
      if (open) open.end.abort();
      open = api = panel = null;
    });
  }

  return {
    activate, goTo,
    comparison: () => (open && open.comparison ? structuredClone(open.comparison) : null),
  };
}

function createReviewPanel(el, task, actions, { colorOf, nameOf }) {
  const { draw, button } = partsOf(el, ["head", "readers", "marks", "questions", "foot"]);
  const go = (key) => key !== null && actions.goTo(key);

  const valueText = ({ options }, value) =>
    value === null ? t("no answer") : [value].flat().map((one) => options.find((option) => option.value === one)?.name ?? String(one)).join(", ") || t("none");
  const verdict = (agreed) => (agreed === false ? h("small", { className: "problem" }, t("differs")) : agreed ? h("small", {}, t("agreed")) : null);

  function showHead({ work, current, state, comparison, of, problem }) {
    const at = work.items.indexOf(current);
    const said = current ? of.get(current.key) : null;
    draw("head", [state, at, work.items.length, said?.differs, comparison?.compared, comparison?.differing, problem], () => {
      if (state === "loading") return [h("p", { role: "status" }, t("Loading the labels..."))];
      if (state === "failed") return [h("p", { role: "alert", className: "problem" }, t("The labels could not be loaded: {problem}", { problem })), button("again", t("Try again"), actions.again)];
      const place = !current ? t("This image is not part of the task.")
        : task.unit === "study" ? t("The whole study")
        : task.unit === "series" ? t("Series {index} of {count}", { index: at + 1, count: work.items.length })
        : t("Image {index} of {count}", { index: at + 1, count: work.items.length });
      return [
        h("div", { className: "row" }, h("strong", { className: "grow" }, place), said && verdict(said.differs === null ? null : !said.differs)),
        h("small", {}, comparison.compared ? t("The readers differ in {n} of the {count} that two or more have finished", { n: comparison.differing, count: comparison.compared }) : t("Nothing has been finished by two readers.")),
      ];
    });
  }

  function showReaders({ state, comparison, hidden, current, of }) {
    const said = current ? of.get(current.key) : null;
    draw("readers", [state, comparison?.readers, [...hidden], said?.statuses], () => {
      if (state !== "ready") return [];
      const names = { done: t("Done"), skipped: t("Skipped"), todo: t("not finished") };
      return [
        h("h3", {}, t("Readers")),
        ...comparison.readers.map((reader, i) => {
          const input = h("input", { type: "checkbox", checked: !hidden.has(i), onchange: () => actions.toggle(i) });
          input.dataset.id = `reader ${i}`;
          return h("label", { className: "row" }, input, h("span", { className: "swatch", mark: colorOf(i) }), h("span", { className: "grow" }, reader), h("small", {}, names[said ? said.statuses[i] : "todo"]));
        }),
        !comparison.readers.length && h("p", {}, t("There are no results for this study.")),
      ];
    });
  }

  function showMarks({ state, comparison, current, of }) {
    const said = current ? of.get(current.key) : null;
    draw("marks", [state, said?.key, said?.labels.map(({ marks }) => marks.map((mark) => mark?.id))], () => {
      if (!task.labels.length || !said) return [];
      const counts = {};
      const rows = said.labels.map(({ label, agreed, marks }) => {
        const n = (counts[label] = (counts[label] || 0) + 1);
        const first = marks.findIndex(Boolean);
        const lacking = agreed === false ? comparison.readers.filter((_, i) => !marks[i] && said.statuses[i] === "done") : [];
        const { frame } = marks[first];
        const what = `${nameOf(label)} ${n}${task.unit !== "frame" && frame > 1 ? ` (${frame})` : ""}`;
        return h("li", {},
          button(`show ${marks[first].id}`, h("span", {}, what, lacking.length > 0 && h("br"), lacking.length > 0 && h("small", { className: "problem" }, t("not by {readers}", { readers: lacking.join(", ") }))), () => actions.look(first, marks[first]), { className: "show", title: t("Show it") }),
          ...marks.map((mark, i) => mark && h("span", { className: "swatch", mark: colorOf(i), title: comparison.readers[i] })),
          verdict(agreed),
        );
      });
      return [h("h3", {}, t("Labels")), rows.length ? h("ul", { "aria-label": t("Labels on this image") }, ...rows) : h("p", { className: "quiet" }, t("No labels here."))];
    });
  }

  function showQuestions({ state, comparison, current, of }) {
    const said = current ? of.get(current.key) : null;
    draw("questions", [state, said?.key, said?.answers], () => {
      if (!said || !said.answers.length) return [];
      return [
        h("h3", {}, t("Questions")),
        ...said.answers.map(({ question: id, agreed, values }) => {
          const question = task.questions.find((one) => one.id === id);
          return h("fieldset", {}, h("legend", {}, question.text, " ", verdict(agreed)),
            ...values.map((value, i) => h("div", { className: "row" }, h("span", { className: "swatch", mark: colorOf(i) }), h("small", {}, comparison.readers[i]), h("span", { className: "grow" }, valueText(question, value)))));
        }),
      ];
    });
  }

  function showFoot({ state, current, comparison }) {
    const [back, on, other] = state === "ready" ? [actions.next(-1), actions.next(1), actions.next(1, actions.differs)] : [null, null, null];
    draw("foot", [state, current && current.key, back, on, other, comparison?.differing], () => [
      h("div", { className: "row" },
        button("back", t("Back"), () => go(back), { disabled: back === null, title: `${t("Back")} (B)` }),
        button("next", t("Next"), () => go(on), { disabled: on === null, className: "grow", title: `${t("Next")} (N)` }),
      ),
      h("div", { className: "row" }, button("next difference", t("Next difference"), () => go(other), { disabled: other === null, className: "main grow", title: `${t("Next difference")} (J)` })),
    ]);
  }

  return {
    show(open) {
      for (const one of [showHead, showReaders, showMarks, showQuestions, showFoot]) one(open);
    },
  };
}
