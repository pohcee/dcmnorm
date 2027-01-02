// The search of the Imaging Data Commons in the start screen's panel: words, a collection, a modality and a body part, or one study by its UID or a link to it.
import "../../viewer/i18n.js";
import { choices, findStudies } from "./api.js";
import { pastedStudy } from "./address.js";
import { button, countText, element, fill, labelled, rowOf, select, sizeText, statusLine, submitButton, textField } from "../panel-parts.js";
import { playRead, readsListed } from "./reads.js";
import { NAME, idcStudy } from "./study.js";

const { t, tn } = globalThis.DVI18n;

function resultOf(found, names, press) {
  return rowOf({
    name: found.description || t("(no description)"), corner: names.get(found.collection) || found.collection, study: found.study,
    facts: [found.modalities.join(", "), found.bodyParts.join(", "), found.patient, globalThis.DVDateFormat.format(found.date)],
    size: [tn("{n} image", "{n} images", found.images), sizeText(found.bytes), found.licenses.join(", ")],
  }, press);
}

/** given: {api, dicomweb, retryMs, onOpened, reads, collections, modalities}, idc()'s. ctx: the panel's (docs/viewer.md "The start screen's sources"). */
export function renderSearch(panel, ctx, given) {
  const { api, dicomweb, retryMs, onOpened } = given;
  const names = new Map(); // collection -> its name
  const root = element("div", "dv-search");
  const form = element("form", "dv-search-form");
  const words = textField("search", { placeholder: t("Description, patient ID, Study Instance UID or link") });
  const collection = select([["", t("All collections")]]);
  const modality = select([["", t("All modalities")]]);
  const bodyPart = select([["", t("All body parts")]]);
  const submit = submitButton(t("Search"));
  const line = element("div", "dv-search-line");
  line.append(labelled(t("Search for"), words), submit);
  const filters = element("div", "dv-search-filters");
  filters.append(labelled(t("Collection"), collection), labelled(t("Modality"), modality), labelled(t("Body part"), bodyPart));
  form.append(line, filters);
  const status = statusLine();
  const results = element("div", "dv-search-results");
  const more = button(t("More studies"), () => find(results.childElementCount), "btn btn-default");
  more.hidden = true;
  const note = element("p", "dv-search-note", t("What you search for is sent to the {archive}, a public archive of de-identified cancer images. Its studies are not for diagnosis.", { archive: NAME }));
  root.append(form, status, results, more, note);
  if (given.reads) {
    const watch = element("section", "dv-search-reads");
    const heading = element("h2", "dv-search-heading", t("Watch a read"));
    const rows = readsListed().map(({ study, protocol, name, about }) => {
      const row = rowOf({ name, facts: about }, () => open(study, null, protocol));
      row.dataset.read = protocol;
      return row;
    });
    watch.append(heading, ...rows);
    root.prepend(watch);
  }
  panel.append(root);

  let search = null; // {given, stop}: the last one
  const failed = (error) => {
    status.textContent = t("The {archive} didn't answer", { archive: NAME }) + ` (${error.message})`;
  };

  function open(studyUid, series, read = null) {
    const { storage, credit, showSeries } = idcStudy({ studyUid, series, api, dicomweb, retryMs });
    // What goes wrong is said by the start screen, over this panel.
    ctx.open({ storage, studyUid, credit }).then((session) => {
      if (onOpened) onOpened({ studyUid, series, read });
      return read ? playRead(session, read) : showSeries(session);
    }).catch((error) => console.warn(error.message));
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
      status.textContent = countText(shown, isMore);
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

  choices(api, given, { signal: ctx.signal, retryMs }).then((found) => {
    for (const { id, name } of found.collections) names.set(id, name);
    fill(collection, found.collections.map(({ id, name }) => [id, name]));
    fill(modality, found.modalities.map((one) => [one, one]));
    fill(bodyPart, found.bodyParts.map((one) => [one, one]));
    for (const at of results.querySelectorAll(".dv-search-corner")) at.textContent = names.get(at.textContent) || at.textContent;
  }, () => {}); // the search says it
  find(0);
  words.focus();
}
