// The search of a DICOMweb server in the start screen's panel.
import "../../viewer/i18n.js";
import { button, countText, element, labelled, rowOf, statusLine, submitButton, textField } from "../panel-parts.js";
import { findStudies } from "./api.js";
import { serverOf, studyFrom } from "./study.js";

const { t, tn } = globalThis.DVI18n;

function resultOf(found, press) {
  return rowOf({
    name: found.name.replaceAll("^", " ").trim() || found.patient || t("(no name)"), corner: globalThis.DVDateFormat.format(found.date),
    facts: [found.patient, found.modalities.join(", "), found.description], size: [found.images ? tn("{n} image", "{n} images", found.images) : ""], study: found.study,
  }, press);
}

/** The address of a server, then its search. */
export function renderServers(panel, ctx, { retryMs }) {
  const form = element("form", "dv-search-form");
  const address = textField("url", { required: true, placeholder: "https://.../dicom-web" });
  const line = element("div", "dv-search-line");
  line.append(labelled(t("Address of the DICOMweb server"), address), submitButton(t("Connect")));
  const note = element("p", "dv-search-note", t("Only a server that asks for no sign-in, and that answers pages of other sites (CORS). What you search for is sent to it."));
  form.append(line, note);
  const search = element("div");
  panel.append(form, search);
  let stop = new AbortController(); // of the search that is shown
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    stop.abort();
    stop = new AbortController();
    search.replaceChildren();
    const url = address.value.trim().replace(/\/studies\/?$/, "");
    try {
      renderSearch(search, { ...ctx, signal: AbortSignal.any([ctx.signal, stop.signal]) }, serverOf({ url, retryMs }));
    } catch {
      search.replaceChildren(element("p", "dv-search-status", t("That is no address of a DICOMweb server")));
    }
  });
  address.focus();
}

/** server: study.js's serverOf(). ctx: the panel's (docs/viewer.md "The start screen's sources"). */
export function renderSearch(panel, ctx, server) {
  const root = element("div", "dv-search");
  panel.append(root);
  const form = element("form", "dv-search-form");
  const name = textField("search");
  const patient = textField();
  const accession = textField();
  const from = textField("date");
  const to = textField("date");
  const line = element("div", "dv-search-line");
  line.append(labelled(t("Patient name"), name), labelled(t("Patient ID"), patient), submitButton(t("Search")));
  const filters = element("div", "dv-search-filters");
  filters.append(labelled(t("Accession number"), accession), labelled(t("Study date from"), from), labelled(t("Study date to"), to));
  form.append(line, filters);
  const status = statusLine();
  const results = element("div", "dv-search-results");
  const more = button(t("More studies"), () => find(results.childElementCount), "btn btn-default");
  more.hidden = true;
  root.append(form, status, results, more);

  let search = null; // {given, stop}: the last one
  function open(studyUid) {
    const { storage, credit } = studyFrom(server, { studyUid });
    ctx.open({ storage, studyUid, credit }).catch(() => {}); // the start screen says it, over this panel
  }

  async function find(offset) {
    if (search) search.stop.abort();
    const day = (field) => field.value.replaceAll("-", "");
    const mine = (search = { given: search && offset ? search.given : {
      name: name.value.trim(), patient: patient.value.trim(), accession: accession.value.trim(), from: day(from), to: day(to),
    }, stop: new AbortController() });
    const signal = AbortSignal.any([ctx.signal, mine.stop.signal]);
    if (!offset) results.replaceChildren();
    more.hidden = true;
    status.textContent = t("Searching...");
    try {
      const { studies, more: isMore } = await findStudies(server, mine.given, { offset, signal });
      if (search !== mine || signal.aborted) return;
      const first = results.childElementCount;
      results.append(...studies.map((found) => resultOf(found, () => open(found.study))));
      status.textContent = countText(results.childElementCount, isMore);
      more.hidden = !isMore;
      if (offset && results.children[first]) results.children[first].focus();
    } catch (error) {
      if (search !== mine || signal.aborted) return;
      const isDenied = error.status === 401 || error.status === 403;
      const said = isDenied ? t("You may not read this from {archive}", { archive: server.name }) : t("The {archive} didn't answer", { archive: server.name });
      status.textContent = `${said} (${error.message})`;
      more.hidden = !offset;
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    find(0);
  });
  find(0);
  name.focus();
}
