// The dialogs of reading protocols: the list of them (start, learn, edit, export, import), and the editor of one, where the reader goes
// over what was recorded: every word that is kept is there to change before it is saved.
//
//   openManager({ list, onStart, onEdit, onRemove, onImport, onRecord, toSkill, on, say })
//   openEditor({ protocol, isNew, onSave(protocol) -> Promise, say })
import { patientData } from "./check.js";
import { validate } from "./page.js";

const DV = (globalThis.DV = globalThis.DV || {});
const { t, tn } = globalThis.DVI18n;
const MOST_BYTES = 256 * 1024;

const make = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};
const button = (text, run, className = "btn btn-default btn-xs", title = "") => {
  const el = make("button", className, text);
  if (title) el.title = title;
  el.type = "button";
  el.addEventListener("click", run);
  return el;
};
let made = 0;
// A field with its label. value(text) is called as it changes.
function field(label, value, onInput, { rows = 0, hint = "", most = 600 } = {}) {
  const box = make("div", "form-group");
  const el = make(rows ? "textarea" : "input", "form-control input-sm");
  el.id = `reading-field-${++made}`;
  if (rows) el.rows = rows;
  el.maxLength = most;
  el.value = value || "";
  el.addEventListener("input", () => onInput(el.value.trim()));
  const name = make("label", "", label);
  name.htmlFor = el.id;
  box.append(name, el);
  if (hint) box.append(make("p", "help-block", hint));
  return box;
}
const set = (object, key, value) => {
  if (value === "" || value === undefined || (Array.isArray(value) && !value.length)) delete object[key];
  else object[key] = value;
};
const words = (text) => [...new Set(text.split(",").map((word) => word.trim()).filter(Boolean))];

function download(name, text, type) {
  globalThis.DVHangingFiles.download({ name, bytes: text, type });
}
const errorText = (error) => (error && error.errors && error.errors.length ? error.errors.slice(0, 3).join("; ") : error && error.status === 409 ? t("It was changed elsewhere meanwhile. Open it again.") : (error && error.message) || t("That did not work. Try again."));

export function openManager({ list, onStart, onEdit, onRemove, onImport, onRecord, toSkill, on, say }) {
  const $m = globalThis.DVHangingDialogs.modal("reading-manage-modal", t("Reading protocols"), "");
  const root = $m[0];
  const body = root.querySelector(".modal-body");
  const foot = root.querySelector(".modal-footer");
  const error = make("div", "alert alert-danger");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const rows = make("ul", "list-group reading-list");
  body.append(make("p", "text-muted small", t("A reading protocol takes you through an exam step by step: each step lays out the images, goes to the right place and says what to look at.")), error, rows);
  const fail = (problem) => {
    error.textContent = errorText(problem);
    error.hidden = false;
  };
  const close = () => $m.modal("hide");

  function rowOf(one) {
    const { id, protocol, scope } = one;
    const row = make("li", "list-group-item reading-row");
    const head = make("div", "reading-row-head");
    head.append(make("strong", "", protocol.name), make("span", "text-muted small", [
      tn("{n} step", "{n} steps", protocol.steps.length),
      one.fits ? t("for this study") : "",
      protocol.review && protocol.review.status === "draft" ? t("Draft") : "",
      scope === "builtin" ? t("comes with the viewer") : "",
    ].filter(Boolean).join(", ")));
    const acts = make("div", "reading-row-acts");
    acts.append(
      button(t("Start"), () => (close(), onStart(id, "reading")), "btn btn-primary btn-xs"),
      button(t("Learn"), () => (close(), onStart(id, "learning"))),
      button(t("Watch"), () => (close(), onStart(id, "learning", true)), undefined, t("The steps go on by themselves. Whatever you do in the viewer stops them")),
      button(scope === "builtin" ? t("Change a copy") : t("Edit"), () => (close(), onEdit(one))),
      button(t("Export"), () => download(`${protocol.id}-reading-protocol.json`, JSON.stringify(protocol, null, 2), "application/json")),
      button(t("Export for an agent"), () => download("SKILL.md", toSkill(protocol, { id }), "text/markdown")),
    );
    if (scope !== "builtin") {
      const remove = button(t("Delete"), () => {
        if (remove.dataset.sure) return void onRemove(id).catch(fail);
        remove.dataset.sure = "1";
        remove.textContent = t("Delete it?");
        remove.className = "btn btn-danger btn-xs";
      });
      acts.append(remove);
    }
    row.append(head, acts);
    return row;
  }
  const draw = () => rows.replaceChildren(...list().sort((a, b) => Number(b.fits) - Number(a.fits)).map(rowOf));
  draw();

  const file = make("input");
  Object.assign(file, { type: "file", accept: ".json,application/json" });
  file.style.display = "none";
  file.addEventListener("change", async () => {
    const [given] = file.files;
    if (!given) return;
    error.hidden = true;
    try {
      if (given.size > MOST_BYTES) throw new Error(t("This file is no reading protocol."));
      const kept = await onImport(await given.text());
      say(t("Imported: {name}", { name: kept.protocol.name }));
    } catch (problem) {
      fail(problem);
    }
    file.value = "";
  });
  const shut = button(t("Close"), close, "btn btn-default");
  const left = (el) => (el.classList.add("pull-left"), el);
  foot.append(file, left(button(t("Record a new one"), () => (close(), onRecord()), "btn btn-default")), left(button(t("Import..."), () => file.click(), "btn btn-default")), shut);
  const off = on(draw);
  $m.on("hidden.bs.modal", off);
  $m.modal("show");
}

// The later of two steps, with what was done in the earlier one.
export function joined(first, second) {
  const out = { ...first, ...second, id: first.id, title: first.title };
  const needs = [...new Set([...(first.needs || []), ...(second.needs || [])])];
  if (needs.length) out.needs = needs;
  if (first.guide || second.guide) {
    const say = [first.guide, second.guide].map((guide) => guide && guide.say).filter(Boolean).join(" ").slice(0, 600);
    out.guide = { ...(first.guide || {}), ...(second.guide || {}), ...(say ? { say } : {}) };
  }
  // A pane of the earlier step needn't be there in the later one.
  if (!second.panes) delete out.panes; // the places are of the layout that they were given with
  const count = out.hang.panes.length;
  if (out.play) out.play = out.play.filter(({ pane }) => pane < count);
  if (out.play && !out.play.length) delete out.play;
  if (out.scroll && out.scroll.pane >= count) delete out.scroll;
  if (out.ask && out.ask.pane >= count) out.ask = (({ pane: _, ...rest }) => rest)(out.ask);
  return out;
}

export function openEditor({ protocol, isNew, onSave, say }) {
  const draft = structuredClone(protocol);
  draft.marks ||= {};
  draft.match ||= {};
  const $m = globalThis.DVHangingDialogs.modal("reading-edit-modal", isNew ? t("Save the reading protocol") : t("Edit the reading protocol"), "");
  const root = $m[0];
  root.querySelector(".modal-dialog").classList.add("modal-lg");
  // A click beside it must not lose what was recorded.
  root.dataset.backdrop = "static";
  const body = root.querySelector(".modal-body");
  const error = make("div", "text-danger reading-error");
  error.setAttribute("role", "alert");
  const steps = make("ol", "reading-edit-steps");

  const selectors = (step) => step.hang.panes.map((pane, i) => {
    const line = make("li", "");
    line.append(make("span", "", [t("Pane {n}", { n: i + 1 }), pane.study === "prior" ? t("prior") : "", pane.modality, pane.view].filter(Boolean).join(", ")));
    for (const key of ["descriptions", "words"]) {
      if (!pane[key]) continue;
      const el = make("input", "form-control input-sm reading-words");
      el.value = pane[key].join(", ");
      el.setAttribute("aria-label", t("Words of the series' description that find it"));
      el.title = t("Words of the series' description that find it");
      el.addEventListener("input", () => set(pane, key, words(el.value)));
      line.append(el);
    }
    return line;
  });
  const does = (step) => [
    step.play ? t("plays") : "",
    step.scroll ? t("scrolls through the scan") : "",
    step.ask && step.ask.measure ? t("asks for a measurement") : "",
    step.ask && step.ask.mark ? t("asks for a place") : "",
    step.keyImage ? t("asks for a key image") : "",
  ].filter(Boolean).join(", ");

  function stepPart(step, i) {
    const item = make("li", "reading-edit-step");
    const move = (by) => {
      draft.steps.splice(i, 1);
      draft.steps.splice(i + by, 0, step);
      draw(i + by);
    };
    const acts = make("div", "reading-row-acts");
    const [up, down] = [button("\u2191", () => move(-1)), button("\u2193", () => move(1))];
    up.setAttribute("aria-label", t("Move up"));
    down.setAttribute("aria-label", t("Move down"));
    up.disabled = i === 0;
    down.disabled = i === draft.steps.length - 1;
    const join = button(t("Join with the next"), () => {
      draft.steps.splice(i, 2, joined(step, draft.steps[i + 1]));
      draw(i);
    });
    join.disabled = i === draft.steps.length - 1;
    const drop = button(t("Delete"), () => {
      draft.steps.splice(i, 1);
      draw(Math.min(i, draft.steps.length - 1));
    });
    drop.disabled = draft.steps.length === 1;
    acts.append(up, down, join, drop);
    const guide = () => (step.guide ||= { say: "" });
    const report = () => (step.report ||= {});
    const list = make("ul", "reading-panes");
    list.append(...selectors(step));
    item.append(
      acts,
      field(t("Name of the step"), step.title, (text) => { step.title = text; }, { most: 120 }),
      field(t("What to look at"), step.guide && step.guide.say, (text) => { guide().say = text; }, { rows: 2 }),
      field(t("Why"), step.guide && step.guide.why, (text) => set(guide(), "why", text), { rows: 2, hint: t("For learning: the reason for this step.") }),
      field(t("Text for the report"), step.report && step.report.findings, (text) => set(report(), "findings", text), { rows: 2, most: 4000, hint: t("Write what differs from patient to patient in brackets: [size].") }),
      make("div", "text-muted small", does(step)),
      list,
    );
    return item;
  }
  function draw(focus) {
    steps.replaceChildren(...draft.steps.map(stepPart));
    if (focus !== undefined) steps.children[focus]?.querySelector("input")?.focus();
  }
  draw();

  const marks = make("div", "reading-marks");
  for (const [id, mark] of Object.entries(draft.marks)) {
    if (mark.else === "middle" && !mark.structure) continue;
    const row = make("div", "reading-mark");
    const pick = make("select", "form-control input-sm");
    pick.setAttribute("aria-label", t("When it is not outlined"));
    for (const [value, text] of [["ask", t("Not outlined: ask the reader")], ["middle", t("Not outlined: the middle of the scan")], ["skip", t("Not outlined: leave its steps out")]]) pick.append(new Option(text, value));
    pick.value = mark.else || "ask";
    pick.addEventListener("change", () => { mark.else = pick.value; });
    row.append(field(t("Place"), mark.label || id, (text) => set(mark, "label", text), { most: 80 }));
    if (mark.structure) row.append(field(t("Names of its outline"), mark.structure, (text) => set(mark, "structure", text), { most: 200, hint: t("What an outline is called in other studies: a regular expression.") }));
    row.append(pick);
    marks.append(row);
  }

  body.append(
    field(t("Name"), draft.name, (text) => { draft.name = text; }, { most: 120 }),
    field(t("Modalities, any of them"), (draft.match.modalities || []).join(", "), (text) => set(draft.match, "modalities", words(text))),
    field(t("Body parts, any of them"), (draft.match.bodyParts || []).join(", "), (text) => set(draft.match, "bodyParts", words(text))),
    ...(marks.children.length ? [make("h5", "", t("Places")), marks] : []),
    make("h5", "", t("Steps")),
    steps,
    error,
  );
  const save = button(t("Save"), async () => {
    for (const step of draft.steps) {
      if (step.guide && !step.guide.say) delete step.guide;
      if (step.report && !step.report.findings && !step.report.impression) delete step.report;
    }
    draft.steps.forEach((step, i) => { if (/^step-\d+$/.test(step.id)) step.id = `step-${i + 1}`; });
    const found = patientData(draft);
    const { valid, errors } = validate(draft);
    if (!valid) {
      error.textContent = found.length ? t("A date or an identifier can't be in a protocol: {where}", { where: found.map(([where]) => where).join("; ") }) : errors.slice(0, 3).join("; ");
      return;
    }
    save.disabled = true;
    try {
      const kept = await onSave(draft);
      say(t("Saved: {name}", { name: kept.protocol.name }));
      $m.modal("hide");
    } catch (problem) {
      error.textContent = errorText(problem);
      save.disabled = false;
    }
  }, "btn btn-primary");
  root.querySelector(".modal-footer").append(button(t("Cancel"), () => $m.modal("hide"), "btn btn-default"), save);
  $m.modal({ backdrop: "static", show: true });
}
