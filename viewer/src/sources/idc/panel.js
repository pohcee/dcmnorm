// The search of the Imaging Data Commons in the start screen's panel: words, a collection, a modality and a body part, or one study by its UID or a link to it.
import "../../viewer/i18n.js";
import { choices, findStudies } from "./api.js";
import { pastedStudy } from "./address.js";
import { NAME, element, idcStudy, sizeText } from "./study.js";

const { t, tn } = globalThis.DVI18n;

let count = 0; // of the panels, for the ids

function labelled(name, control) {
  count += 1;
  control.id = `dv-idc-${count}`;
  const label = element("label", "", name);
  label.htmlFor = control.id;
  const field = element("div", "dv-idc-field");
  field.append(label, control);
  return field;
}

function select(options) {
  const made = element("select", "form-control");
  made.append(...options.map(([value, text]) => Object.assign(element("option", "", text), { value })));
  return made;
}
// The ones there are to choose from, after "all of them".
function fill(control, options) {
  const { value } = control;
  control.append(...options.map(([id, text]) => Object.assign(element("option", "", text), { value: id })));
  control.value = value;
}

function resultOf(found, names, press) {
  const row = element("button", "dv-idc-study");
  row.type = "button";
  const facts = [
    found.modalities.join(", "), found.bodyParts.join(", "), found.patient, globalThis.DVDateFormat.format(found.date),
  ].filter(Boolean).join(" · ");
  const size = [tn("{n} image", "{n} images", found.images), sizeText(found.bytes), found.licenses.join(", ")].filter(Boolean).join(" · ");
  row.append(
    element("span", "dv-idc-name", found.description || t("(no description)")), element("span", "dv-idc-collection", names.get(found.collection) || found.collection),
    element("span", "dv-idc-facts", facts), element("span", "dv-idc-size", size),
  );
  row.dataset.study = found.study;
  row.addEventListener("click", press);
  return row;
}

/** given: {api, retryMs, collections, modalities}, idc()'s. ctx: the panel's (docs/viewer.md "The start screen's sources"). */
export function renderSearch(panel, ctx, given) {
  const { api, retryMs } = given;
  const names = new Map(); // collection -> its name
  const root = element("div", "dv-idc");
  const form = element("form", "dv-idc-form");
  const words = Object.assign(element("input", "form-control"), {
    type: "search", autocomplete: "off", spellcheck: false, placeholder: t("Description, patient ID, Study Instance UID or link"),
  });
  const collection = select([["", t("All collections")]]);
  const modality = select([["", t("All modalities")]]);
  const bodyPart = select([["", t("All body parts")]]);
  const submit = Object.assign(element("button", "btn btn-primary", t("Search")), { type: "submit" });
  const line = element("div", "dv-idc-line");
  line.append(labelled(t("Search for"), words), submit);
  const filters = element("div", "dv-idc-filters");
  filters.append(labelled(t("Collection"), collection), labelled(t("Modality"), modality), labelled(t("Body part"), bodyPart));
  form.append(line, filters);
  const status = element("p", "dv-idc-status");
  status.setAttribute("role", "status");
  const results = element("div", "dv-idc-results");
  const more = Object.assign(element("button", "btn btn-default", t("More studies")), { type: "button", hidden: true });
  const note = element("p", "dv-idc-note", t("What you search for is sent to the {archive}, a public archive of de-identified cancer images. Its studies are not for diagnosis.", { archive: NAME }));
  root.append(form, status, results, more, note);
  panel.append(root);

  let search = null; // {given, stop}: the last one
  const failed = (error) => {
    status.textContent = t("The {archive} didn't answer", { archive: NAME }) + ` (${error.message})`;
  };

  function open(studyUid, series) {
    const { storage, credit, showSeries } = idcStudy({ studyUid, series, api, retryMs });
    // What goes wrong is said by the start screen, over this panel.
    ctx.open({ storage, studyUid, credit }).then((session) => showSeries(session)).catch(() => {});
  }

  async function find(offset) {
    if (search) search.stop.abort();
    const mine = (search = { given: search && offset ? search.given : {
      text: words.value.trim(), collection: collection.value, modality: modality.value, bodyPart: bodyPart.value,
    }, stop: new AbortController() });
    const signal = AbortSignal.any([ctx.signal, mine.stop.signal]);
    if (!offset) results.replaceChildren();
    more.hidden = true;
    status.textContent = t("Searching...");
    try {
      const { studies, more: isMore } = await findStudies(api, mine.given, given, { offset, signal, retryMs });
      if (search !== mine || signal.aborted) return;
      const first = results.childElementCount;
      results.append(...studies.map((found) => resultOf(found, names, () => open(found.study, null))));
      const shown = results.childElementCount;
      status.textContent = !shown ? t("No study was found.") : isMore ? tn("The first {n} study", "The first {n} studies", shown) : tn("{n} study", "{n} studies", shown);
      more.hidden = !isMore;
      if (offset && results.children[first]) results.children[first].focus();
    } catch (error) {
      if (search !== mine || signal.aborted) return;
      failed(error);
      more.hidden = !offset;
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const named = pastedStudy(words.value);
    if (named) open(named.study, named.series);
    else find(0);
  });
  for (const control of [collection, modality, bodyPart]) control.addEventListener("change", () => find(0));
  more.addEventListener("click", () => find(results.childElementCount));

  choices(api, given, { signal: ctx.signal, retryMs }).then((found) => {
    for (const { id, name } of found.collections) names.set(id, name);
    fill(collection, found.collections.map(({ id, name }) => [id, name]));
    fill(modality, found.modalities.map((one) => [one, one]));
    fill(bodyPart, found.bodyParts.map((one) => [one, one]));
    for (const at of results.querySelectorAll(".dv-idc-collection")) at.textContent = names.get(at.textContent) || at.textContent;
  }, () => {}); // the search says it
  find(0);
  words.focus();
}
