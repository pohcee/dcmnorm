// The studies of the NCI Imaging Data Commons (IDC) on the published page (page.js): a public archive of cancer images. The browser fetches them from IDC
// itself. address.js: how a study is named; storage.js: the study as the viewer reads it.
import { aboutStudy } from "./api.js";
import { pastedStudy } from "./address.js";
import { dicomWeb } from "./requests.js";
import { API, DICOMWEB, PORTAL } from "./services.js";
import { idcStorage } from "./storage.js";
import { words } from "./words.js";

export { askedOf } from "./address.js";

const element = (name, className, text) => Object.assign(document.createElement(name), className ? { className } : {}, text ? { textContent: text } : {});

// This page with a study, or without one. What else its address says stays: its language.
function pageOf({ study = null, series = null } = {}) {
  const url = new URL(location.href);
  for (const [name, value] of Object.entries({ idc: study, series, sample: null })) {
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
  }
  url.hash = "";
  return url.href;
}
/** The page without a study. */
export const plainPage = () => pageOf();

function linkTo(href, text) {
  const link = element("a", "", text);
  link.href = href;
  if (new URL(href, location.href).origin !== location.origin) Object.assign(link, { target: "_blank", rel: "noopener noreferrer" });
  return link;
}

/** On the start screen: a field for a study. `given`: what the page's address named and is no study. */
export function offerIdc(root, language, given) {
  const next = root.querySelector("#local-start-choose");
  if (!next || root.querySelector(".page-idc")) return;
  const text = words(language);
  const form = element("form", "page-idc");
  const label = element("label", "", text.offer);
  const field = element("input");
  Object.assign(field, { type: "text", id: "page-idc-study", name: "study", placeholder: text.field, spellcheck: false, autocomplete: "off", value: given || "" });
  label.htmlFor = field.id;
  const button = element("button", "", text.open);
  button.type = "submit";
  const wrong = element("p", "page-idc-wrong", given ? text.notNamed : "");
  wrong.id = "page-idc-wrong";
  wrong.setAttribute("role", "alert");
  field.setAttribute("aria-describedby", wrong.id);
  const line = element("span", "page-idc-line");
  line.append(field, button);
  form.append(label, line, wrong);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const named = pastedStudy(field.value);
    wrong.textContent = named ? "" : text.notNamed;
    if (named) location.assign(pageOf(named));
    else field.focus();
  });
  next.append(form);
}

const sizeOf = (bytes, language) => `${new Intl.NumberFormat(language || "en", { maximumFractionDigits: 0 }).format(Math.max(1, bytes / 1e6))} MB`;

// Above the viewer: where the study is from and under which license, what isn't loaded, and what went wrong. -> show(state), storage.js's
function idcBar(study, language, load) {
  const text = words(language);
  const bar = element("section", "page-sample-bar page-idc-bar");
  bar.setAttribute("aria-label", "Imaging Data Commons");
  const about = element("div", "page-sample-about");
  const name = element("strong", "", "Imaging Data Commons");
  const from = element("span", "page-idc-from");
  about.append(name, from);
  const status = element("div", "page-idc-status", text.asking);
  status.setAttribute("role", "status");
  const held = element("div", "page-idc-held");
  held.hidden = true;
  const more = element("div", "page-sample-more page-sample-links");
  const portal = linkTo(`${PORTAL}/v3/viewer/?StudyInstanceUIDs=${study}`, text.portal);
  more.append(portal, linkTo(plainPage(), text.own));
  const close = element("button", "page-sample-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", text.close);
  close.addEventListener("click", () => {
    bar.remove();
    document.body.classList.remove("has-sample-bar");
  });
  bar.append(about, status, held, more, close);
  document.body.classList.add("has-sample-bar");
  document.body.prepend(bar);

  return (state) => {
    if (state.about) {
      const { collections, licenses, dois } = state.about;
      name.textContent = ["Imaging Data Commons", collections.join(", ")].filter(Boolean).join(": ");
      from.replaceChildren();
      if (licenses.length) from.append(element("span", "", `${text.license} ${licenses.join(", ")}`));
      if (dois.length) {
        const source = element("span", "", `${text.source} `);
        dois.forEach((doi, i) => source.append(i ? ", " : "", linkTo(`https://doi.org/${doi}`, doi)));
        from.append(source);
      }
    }
    if (state.slides) portal.href = `${PORTAL}/slim/studies/${study}`;
    const line = [state.problem && `${state.problem}.`, state.slides && text.slides].filter(Boolean).join(" ");
    if (status.textContent !== line) status.textContent = line; // read out again only when it is another
    held.hidden = !state.held.length;
    held.replaceChildren(element("span", "", text.held), ...state.held.map((series) => {
      const button = element("button", "", text.load(series.name === series.modality ? series.modality : `${series.modality} ${series.name}`, sizeOf(series.bytes, language)));
      button.type = "button";
      button.addEventListener("click", () => load(series.series));
      return button;
    }));
  };
}

/** The study with its bar -> {storage, subtitle}. */
export function idcStudy({ study, series }, language) {
  const show = idcBar(study, language, (uid) => storage.load(uid));
  const storage = idcStorage({
    service: dicomWeb(DICOMWEB),
    about: (uid, signal) => aboutStudy(API, uid, signal),
    text: words(language).errors,
    series,
    onState: show,
  });
  return { storage, subtitle: "Imaging Data Commons" };
}

/** The series that the page was asked for, on the whole screen. One that isn't an image, or isn't of the study, leaves the screen as it is. */
export async function showSeries(session, storage, series) {
  if (!series || !storage.hasImages(series)) return;
  const { screens: [own] } = session.layout.get();
  await session.layout.set({ screens: [{ screenId: own ? own.screenId : "main", rows: 1, cols: 1, panes: [{ series, view: "stack" }] }] });
}
