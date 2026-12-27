// The panel of labeling(): what to do, the labels to draw with, the questions about the image, what a model suggested, and the
// way on. It shows what labeler.js gives it and calls its actions; it keeps nothing itself.
//
//   createPanel(el, task, actions) -> { show(open) }
//
// `el` is in a shadow root: the styles are the panel's own, with the colours of the viewer's theme. The parts that take input are
// built once for an item and brought up to date in place, so that what is typed and where the focus is stay.
import { MASK } from "./task.js";
import "../viewer/i18n.js";
import { isSlide } from "./work.js";

const { t, tn } = globalThis.DVI18n;

const PAINT = [["segment-brush", () => t("Brush")], ["segment-eraser", () => t("Eraser")], ["segment-freehand", () => t("Freehand fill")], ["segment-polygon", () => t("Polygon fill")], ["segment-grow", () => t("Grow region")]];

const STYLE = `
  :host { font: 13px/1.45 var(--dv-font, system-ui, sans-serif); color: var(--text-light); }
  .panel { display: flex; flex-direction: column; min-height: 100%; }
  .part { padding: 10px 12px; border-bottom: 1px solid var(--border-color); }
  .part:empty, [hidden] { display: none !important; }
  h3 { margin: 0 0 6px; font-size: 13px; font-weight: 600; }
  p { margin: 0 0 6px; white-space: pre-line; }
  p:last-child { margin-bottom: 0; }
  small, .quiet { color: var(--text-muted); font-size: 12px; }
  button, input, textarea { font: inherit; color: inherit; }
  button { padding: 5px 9px; border: 1px solid var(--border-color); border-radius: 4px; background: var(--bg-dark); cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--text-muted); }
  button:disabled { opacity: 0.45; cursor: default; }
  button.main { background: var(--primary-color); border-color: var(--primary-color); color: #fff; font-weight: 600; }
  :focus-visible { outline: 2px solid var(--primary-color); outline-offset: 1px; }
  .bar { height: 4px; margin: 6px 0; border-radius: 2px; background: var(--border-color); overflow: hidden; }
  .bar > div { height: 100%; background: var(--primary-color); }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .row > button { min-width: min-content; overflow-wrap: normal; white-space: nowrap; }
  .grow { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  summary { cursor: pointer; font-weight: 600; }
  summary + * { margin-top: 6px; }
  ol { margin: 0; padding: 0; list-style: none; counter-reset: step; }
  .step { display: flex; gap: 8px; margin-top: 8px; counter-increment: step; }
  .step::before { content: counter(step); flex: none; width: 20px; height: 20px; border: 1px solid var(--text-muted); border-radius: 50%; font-size: 12px; line-height: 19px; text-align: center; }
  .step.done::before { content: "\\2713"; border-color: #3fb950; color: #3fb950; }
  .step.now::before { border-color: var(--primary-color); background: var(--primary-color); color: #fff; }
  .labels { display: grid; gap: 5px; }
  .label { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; }
  .label[aria-pressed="true"] { border-color: var(--mark); box-shadow: inset 0 0 0 1px var(--mark); }
  .swatch { flex: none; width: 12px; height: 12px; border: 2px solid var(--mark); border-radius: 3px; }
  .swatch.filled { background: var(--mark); }
  .swatch.filled.open { background: none; }
  .swatch.open { border-style: dashed; }
  .tools { margin: 8px 0; }
  .tools button { padding: 3px 7px; }
  .tools button[aria-pressed="true"] { border-color: var(--primary-color); box-shadow: inset 0 0 0 1px var(--primary-color); }
  kbd { flex: none; min-width: 18px; padding: 0 4px; border: 1px solid var(--border-color); border-radius: 3px; color: var(--text-muted); font: 11px/16px var(--dv-font, system-ui, sans-serif); text-align: center; }
  ul { margin: 8px 0 0; padding: 0; list-style: none; }
  li { display: flex; align-items: center; gap: 6px; padding: 2px 0; }
  li .show { flex: 1; min-width: 0; padding: 3px 4px; border-color: transparent; background: none; text-align: left; overflow-wrap: anywhere; }
  .small { padding: 2px 7px; }
  fieldset { margin: 0 0 10px; padding: 0; border: 0; min-width: 0; }
  legend { padding: 0; margin-bottom: 4px; font-weight: 600; }
  fieldset label { display: flex; align-items: flex-start; gap: 6px; padding: 3px 0; cursor: pointer; }
  fieldset input[type="radio"], fieldset input[type="checkbox"] { margin: 3px 0 0; accent-color: var(--primary-color); }
  textarea, input[type="number"] { box-sizing: border-box; width: 100%; padding: 5px 7px; border: 1px solid var(--border-color); border-radius: 4px; background: var(--bg-darker); }
  textarea { min-height: 52px; resize: vertical; }
  input[type="number"] { width: 110px; }
  .from { margin-top: 3px; padding: 4px 6px; border: 1px dashed var(--text-muted); border-radius: 4px; }
  .foot { position: sticky; bottom: 0; margin-top: auto; border-top: 1px solid var(--border-color); border-bottom: 0; background: var(--card-bg); }
  .foot .row + .row, .foot p + .row { margin-top: 8px; }
  .problem { color: #ff8f85; }
`;

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (name === "mark") el.style.setProperty("--mark", value);
    else if (name in el && name !== "role") el[name] = value;
    else el.setAttribute(name, value);
  }
  el.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return el;
}

/** The parts of a panel, in `el`, with its styles. -> draw(name, key, make) makes a part again when `key` is another; button() */
export function partsOf(el, names) {
  const styles = new CSSStyleSheet();
  styles.replaceSync(STYLE);
  el.getRootNode().adoptedStyleSheets = [styles];
  const parts = Object.fromEntries(names.map((name) => [name, h("div", { className: `part ${name}` })]));
  el.append(h("div", { className: "panel" }, ...Object.values(parts)));

  const keys = new Map();
  function draw(name, key, make) {
    const now = JSON.stringify(key);
    if (keys.get(name) === now) return;
    keys.set(name, now);
    const root = el.getRootNode();
    const focus = root.activeElement && parts[name].contains(root.activeElement) ? root.activeElement.dataset.id : null;
    parts[name].replaceChildren(...make().filter(Boolean));
    if (focus) [...parts[name].querySelectorAll("[data-id]")].find((one) => one.dataset.id === focus)?.focus();
  }

  const button = (id, text, run, props = {}) => {
    const made = h("button", { type: "button", onclick: run, ...props }, text);
    made.dataset.id = id;
    return made;
  };
  return { draw, button };
}

export function createPanel(el, task, actions) {
  const { draw, button } = partsOf(el, ["head", "todo", "marks", "questions", "model", "foot"]);
  const kindOf = (id) => task.labels.find((kind) => kind.id === id);

  // ---- where the reader is ----

  function placeText({ items }, item) {
    const values = { index: items.indexOf(item) + 1, count: items.length };
    if (task.unit === "study") return t("The whole study");
    if (task.unit === "series") return t("Series {index} of {count}", values);
    return t("Image {index} of {count}", values);
  }

  function showHead({ work, current, state }) {
    const { total, done, skipped } = work.progress();
    const status = current && current.status;
    draw("head", [state, total, done, skipped, current && current.key, status], () => {
      if (state === "loading") return [h("p", { role: "status" }, t("Loading the labels..."))];
      const finished = done + skipped;
      const bar = h("div", { className: "bar", role: "progressbar", "aria-label": t("Progress"), "aria-valuemin": "0", "aria-valuemax": String(total), "aria-valuenow": String(finished) }, h("div"));
      bar.firstChild.style.width = `${total ? (100 * finished) / total : 0}%`;
      const place = current ? placeText(work, current) : t("This image is not part of the task.");
      const said = { done: t("Done"), skipped: t("Skipped") }[status];
      const about = current && current.title.description;
      return [
        h("div", { className: "row" }, h("strong", { className: "grow" }, place), said && h("small", {}, said)),
        about && h("small", {}, about),
        bar,
        h("small", {}, t("{done} of {count} finished", { done: finished, count: total })),
      ];
    });
  }

  // ---- what to do ----

  const isOpen = { instructions: true };
  function stepStates(work, item) {
    if (!item) return task.steps.map(() => "");
    const left = work.missing(item);
    const isLeft = (id, kind) => left.some((one) => one.kind === kind && one[kind].id === id);
    const isDone = ({ labels, questions }) => {
      const needed = labels.map(kindOf).filter(({ min }) => min > 0);
      const asked = work.asked(item).filter(({ id, required }) => questions.includes(id) && required);
      if (!needed.length && !asked.length) return item.status !== "todo";
      return !needed.some(({ id }) => isLeft(id, "label")) && !asked.some(({ id }) => isLeft(id, "question"));
    };
    const states = task.steps.map((step) => (isDone(step) ? "done" : ""));
    const now = states.indexOf("");
    if (now >= 0) states[now] = "now";
    return states;
  }

  function showTodo({ work, current }) {
    if (!task.instructions && !task.steps.length) return;
    const states = stepStates(work, current);
    draw("todo", states, () => {
      const steps = task.steps.map(({ title, text }, i) =>
        h("li", { className: `step ${states[i]}`, "aria-current": states[i] === "now" ? "step" : null }, h("div", { className: "grow" }, title && h("strong", {}, title), title && text && h("br"), text)),
      );
      const summary = h("summary", {}, t("Instructions"));
      summary.dataset.id = "instructions";
      const details = h("details", { open: isOpen.instructions, ontoggle: () => (isOpen.instructions = details.open) },
        summary,
        h("div", {}, task.instructions && h("p", {}, task.instructions), steps.length > 0 && h("ol", {}, ...steps)),
      );
      return [details];
    });
  }

  // ---- labels ----

  const percent = (confidence) => (confidence === undefined ? "" : ` ${Math.round(confidence * 100)}%`);

  function markRow(label, n) {
    const { name, color } = kindOf(label.label);
    const isSuggested = label.state === "suggested";
    const from = label.source === "model" ? (isSuggested ? t("suggested") : t("accepted")) : "";
    const what = `${name} ${n}`;
    const frame = task.unit !== "frame" && label.frame > 1 ? ` (${label.frame})` : "";
    return h("li", {},
      h("span", { className: `swatch${isSuggested ? " open" : ""}`, mark: color }),
      button(`show ${label.id}`, h("span", {}, `${what}${frame} `, from && h("small", {}, `${from}${percent(label.confidence)}`)), () => actions.look(label.id), { className: "show", title: label.note || t("Show it, to change it") }),
      isSuggested && button(`yes ${label.id}`, "\u2713", () => actions.accept(label.id), { className: "small", "aria-label": t("Accept {name}", { name: what }), title: t("Accept") }),
      button(`no ${label.id}`, "\u00d7", () => actions.drop(label.id), { className: "small", "aria-label": isSuggested ? t("Reject {name}", { name: what }) : t("Delete {name}", { name: what }), title: isSuggested ? t("Reject") : t("Delete") }),
    );
  }

  // Masks of one label, all that wait or all that count: one on each image, in one row.
  function maskRow(labels, n) {
    const [first] = labels;
    const { name, color } = kindOf(first.label);
    const isSuggested = first.state === "suggested";
    const ids = labels.map(({ id }) => id);
    const isModels = labels.some(({ source }) => source === "model");
    const from = !isModels ? "" : isSuggested ? t("suggested") : labels.some(({ edited }) => edited) ? t("accepted, changed") : t("accepted");
    const sure = labels.map(({ confidence }) => confidence).filter((c) => c !== undefined);
    const what = `${name} ${n}`;
    const images = labels.length > 1 || task.unit === "series" || task.unit === "study" ? ` (${tn("{n} image", "{n} images", labels.length)})` : "";
    return h("li", {},
      h("span", { className: `swatch filled${isSuggested ? " open" : ""}`, mark: color }),
      button(`show ${ids[0]}`, h("span", {}, `${what}${images} `, from && h("small", {}, `${from}${isSuggested && sure.length ? percent(Math.min(...sure)) : ""}`)), () => actions.lookAt(ids), { className: "show", title: first.note || t("Show it, to change it") }),
      isSuggested && button(`yes ${ids[0]}`, "\u2713", () => actions.accept(ids), { className: "small", "aria-label": t("Accept {name}", { name: what }), title: t("Accept") }),
      button(`no ${ids[0]}`, "\u00d7", () => actions.drop(ids), { className: "small", "aria-label": isSuggested ? t("Reject {name}", { name: what }) : t("Delete {name}", { name: what }), title: isSuggested ? t("Reject") : t("Delete") }),
    );
  }

  const paintTools = (maskTool) =>
    h("div", { className: "row tools", role: "group", "aria-label": t("Tools for painting") },
      ...PAINT.map(([name, text]) => button(name, text(), () => actions.useMaskTool(name), { "aria-pressed": String(maskTool === name) })));

  function showLabels({ current, tool, maskTool, state, submitting }) {
    if (!task.labels.length) return;
    const marks = current ? current.labels.filter((label) => label.state !== "rejected") : [];
    const off = state !== "ready" || !current || submitting;
    draw("marks", [off, tool, maskTool, marks.map(({ id, state: is, frame, edited }) => [id, is, frame, edited])], () => {
      const counts = {};
      const number = ({ label }) => (counts[label] = (counts[label] || 0) + 1);
      const painted = new Map();
      for (const label of marks.filter(({ type }) => type === MASK)) {
        const key = label.mask.tiles ? label.id : `${label.label} ${label.state}`; // on a slide each by itself
        painted.set(key, [...(painted.get(key) || []), label]);
      }
      const rows = [
        ...marks.filter(({ type }) => type !== MASK).map((label) => markRow(label, number(label))),
        ...[...painted.values()].map((labels) => maskRow(labels, number(labels[0]))),
      ];
      const buttons = task.labels.map((kind) =>
        button(`label ${kind.id}`, h("span", { className: "grow" }, kind.name, kind.description && h("br"), kind.description && h("small", {}, kind.description)), () => actions.choose(kind), {
          className: "label", mark: kind.color, disabled: off, "aria-pressed": String(tool === kind.id),
        }),
      );
      buttons.forEach((made, i) => {
        made.prepend(h("span", { className: `swatch${task.labels[i].shape === MASK ? " filled" : ""}` }));
        if (task.labels[i].shortcut) made.append(h("kbd", {}, task.labels[i].shortcut));
      });
      const chosen = tool && kindOf(tool);
      return [
        h("h3", {}, t("Labels")),
        h("div", { className: "labels" }, ...buttons),
        chosen && chosen.shape !== MASK && h("p", { className: "quiet" }, t("Draw on the image, or drag a mark to change it. Choose the label again to stop.")),
        chosen && chosen.shape === MASK && paintTools(maskTool),
        chosen && chosen.shape === MASK && h("p", { className: "quiet" }, t("Paint on the image. With Shift the brush erases. Choose the label again to stop.")),
        rows.length > 0 && h("ul", { "aria-label": t("Labels on this image") }, ...rows),
      ];
    });
  }

  // ---- questions ----

  let fields = new Map(); // question id -> show(answer)

  function field(question) {
    const { id, text, type, options, required, min, max, unit } = question;
    const from = h("div", { className: "from", hidden: true });
    const inputs = [];
    let read;
    if (type === "choice" || type === "choices") {
      const kind = type === "choice" ? "radio" : "checkbox";
      const labels = options.map(({ value, name }, i) => {
        const input = h("input", {
          type: kind, name: `q-${id}`,
          onchange: () => actions.answer(id, type === "choice" ? value : options.filter((_, n) => inputs[n].checked).map((option) => option.value)),
        });
        input.dataset.id = `q ${id} ${i}`;
        inputs.push(input);
        return h("label", {}, input, name);
      });
      read = (value) => inputs.forEach((input, i) => (input.checked = [value].flat().includes(options[i].value)));
      return { el: h("fieldset", {}, h("legend", {}, text, !required && h("small", {}, ` ${t("(optional)")}`)), ...labels, from), read, from };
    }
    const input = h(type === "text" ? "textarea" : "input", {
      "aria-label": text,
      ...(type === "number" ? { type: "number", step: "any", min: min ?? "", max: max ?? "" } : { maxLength: 4000 }),
      oninput: () => actions.answer(id, input.value === "" || !input.validity.valid ? null : input.value),
    });
    input.dataset.id = `q ${id}`;
    // Not while it is typed in: "1." is on its way to "1.5".
    read = (value, isNew) => {
      if (isNew || el.getRootNode().activeElement !== input) input.value = value ?? "";
    };
    return { el: h("fieldset", {}, h("legend", {}, text, !required && h("small", {}, ` ${t("(optional)")}`)), h("div", { className: "row" }, input, unit && h("span", {}, unit)), from), read, from };
  }

  function showQuestions({ work, current, state, submitting }) {
    if (!task.questions.length) return;
    const off = state !== "ready" || !current || submitting;
    const asked = current ? work.asked(current) : [];
    const before = fields;
    draw("questions", [off, current && current.key, asked.map(({ id }) => id)], () => {
      fields = new Map(asked.map((question) => [question.id, field(question)]));
      const set = h("div", {}, ...[...fields.values()].map((one) => one.el));
      for (const one of fields.values()) one.el.disabled = off;
      return asked.length ? [h("h3", {}, t("Questions")), set] : [];
    });
    for (const [id, { read, from }] of fields) {
      const said = current && current.answers[id];
      read(said ? said.value : undefined, fields !== before);
      const isSuggested = !!said && said.state === "suggested";
      if (from.hidden === !isSuggested) continue;
      from.hidden = !isSuggested;
      from.replaceChildren(...(isSuggested ? [h("div", { className: "row" }, h("small", { className: "grow" }, `${t("suggested")}${percent(said.confidence)}`), button(`confirm ${id}`, t("Accept"), () => actions.confirm(id), { className: "small" }))] : []));
    }
  }

  // ---- the model ----

  function showModel({ work, current, state, asking, submitting }) {
    if (!actions.model) return;
    const open = current ? work.openOf(current) : { labels: [], questions: [] };
    const count = open.labels.length + open.questions.length;
    const left = work.items.filter((item) => item.status === "todo" && !item.asked && !isSlide(item)).length;
    const ofSlide = !!current && isSlide(current);
    const off = state !== "ready" || submitting;
    const progress = asking && asking.progress;
    const { name = "" } = actions.model;
    draw("model", [name, off, count, left, ofSlide, !!asking, progress, current && current.status], () => {
      const ended = progress ? progress.done + progress.failed + progress.skipped : 0;
      return [
        h("h3", {}, t("AI suggestions")),
        h("p", { className: "quiet" }, name ? t("Small copies of the images are sent to {name}.", { name }) : t("Small copies of the images are sent to a model.")),
        asking && h("p", { role: "status" }, progress ? t("Asking: {done} of {count} images", { done: ended, count: progress.total }) : t("Asking...")),
        h("div", { className: "row" },
          asking ? button("stop", t("Stop"), actions.stop)
          : [
            button("ask all", tn("Suggest for {n} left", "Suggest for all {n} left", left), () => actions.suggest("all"), { disabled: off || !left }),
            ofSlide ? button("ask view", t("Suggest for this view"), () => actions.suggest("view"), { disabled: off || !task.labels.length || current.status !== "todo", title: t("What the pane shows of the slide is sent") })
            : button("ask", t("Only this one"), () => actions.suggest("current"), { disabled: off || !current || current.status !== "todo" }),
          ],
        ),
        count > 0 && h("div", { className: "row" }, button("accept all", tn("Accept {n} here", "Accept all {n} here", count), actions.acceptAll, { disabled: off, title: t("Accept all here") }), h("kbd", {}, "Y")),
      ];
    });
  }

  // ---- the way on ----

  function savedText({ saving, saveProblem, submitted, changes }) {
    if (saveProblem) return t("Not saved: {problem}", { problem: saveProblem });
    if (submitted) return t("Submitted");
    if (!actions.isSaved || !changes) return "";
    return saving || !actions.isKept() ? t("Saving...") : t("Saved");
  }

  function showFoot(open) {
    const { work, current, state, message, saveProblem, submitting, submitted } = open;
    const { todo, total } = work.progress();
    const off = state !== "ready" || !current || submitting;
    const at = work.items.indexOf(current);
    const text = savedText(open);
    draw("foot", [off, at <= 0, message, text, todo, total, submitting, submitted, state], () => [
      message && h("p", { role: message.isProblem ? "alert" : "status", className: message.isProblem ? "problem" : null }, message.text),
      state === "failed" && button("again", t("Try again"), actions.again),
      h("div", { className: "row" },
        button("back", t("Back"), actions.back, { disabled: off || at <= 0, title: `${t("Back")} (B)` }),
        button("skip", t("Skip"), actions.skip, { disabled: off, title: `${t("Skip")} (J)` }),
        button("next", t("Done, next"), actions.next, { disabled: off, className: "main grow", title: `${t("Done, next")} (N)` }),
      ),
      actions.canSubmit && h("div", { className: "row" },
        button("submit", submitting ? t("Submitting...") : t("Submit"), actions.submit, { className: todo === 0 && !submitted ? "main grow" : "grow", disabled: state !== "ready" || submitting || submitted || !total || todo > 0 }),
      ),
      text && h("div", { className: "row" }, h("small", { className: `grow${saveProblem ? " problem" : ""}`, role: "status" }, text), saveProblem && state === "ready" && button("save again", t("Try again"), actions.again, { className: "small" })),
    ]);
  }

  return {
    show(open) {
      for (const one of [showHead, showTodo, showLabels, showQuestions, showModel, showFoot]) one(open);
    },
  };
}
