// A study of the Imaging Data Commons as a StudyStorage: its files come from the archive's public buckets (../buckets.js), and `credit` says where the study is
// from and under which license, what of it isn't loaded, and what went wrong.
import "../../viewer/i18n.js";
import { loadWasmModule } from "../../core/decode/wasm-module.js";
import { STORAGE, listFiles, readFile } from "../buckets.js";
import { readHead } from "../file-head.js";
import { fileStudies } from "../file-study.js";
import { element, linkTo, stateParts } from "../panel-parts.js";
import { API, studyOf, titlesOf } from "./api.js";
import { DICOMWEB, frameService } from "./frames.js";

const { t } = globalThis.DVI18n;

export const NAME = "Imaging Data Commons";
const VIEWER = "https://viewer.imaging.datacommons.cancer.gov/v3/viewer/?StudyInstanceUIDs=";
const COLLECTIONS = "https://portal.imaging.datacommons.cancer.gov/collections/";

/** The servers that the browser asks: for a page's `connect-src`. */
export const connect = Object.freeze([new URL(API).origin, STORAGE, new URL(DICOMWEB).origin]);

// The archive's page for a study. Its radiology viewer shows no slides: the page of a slide's collection says more of it.
function pageOf(study, found) {
  const [collection] = found ? found.about.collections : [];
  const isSlide = !!found && found.series.some(({ modality }) => modality === "SM");
  return isSlide && collection ? `${COLLECTIONS}${encodeURIComponent(collection)}/` : VIEWER + study;
}

const doiLink = (doi, text = doi) => linkTo(`https://doi.org/${doi}`, text);

// Which series come from which publication, for a study with several. titles: titlesOf()'s; until they are there, or without them, the ids.
function sourceList(sources, titles) {
  const made = element("details", "dv-credit-held dv-credit-sources");
  const all = element("ul", "dv-credit-list");
  all.append(...sources.map(({ collection, analysis, license, doi, series }) => {
    const one = element("li");
    const id = analysis || collection;
    const names = new Map(); // what its series are called -> how many are
    for (const { modality, name } of series) {
      const said = [modality, name === modality ? "" : name].filter(Boolean).join(" ");
      names.set(said, (names.get(said) || 0) + 1);
    }
    const facts = element("div", "dv-credit-facts");
    facts.append(...[doi && doiLink(doi), license && element("span", "", license)].filter(Boolean));
    const own = element("ul", "dv-credit-series");
    own.append(...[...names].map(([said, n]) => element("li", "", n > 1 ? `${said} (${n})` : said)));
    one.append(element("div", "dv-credit-title", titles.get(id) || id), facts, own);
    return one;
  }));
  made.append(element("summary", "", t("Sources: {count}", { count: sources.length })), all);
  return made;
}

// The line in the status bar. The texts are in the viewer's language once it is loaded, so nothing is made before the study is asked for.
function show(credit, study, storage, { found, held, problem }, { isLimited, sources }) {
  const parts = [linkTo(pageOf(study, found), [NAME, found ? found.about.collections.join(", ") : ""].filter(Boolean).join(": "))];
  if (found) {
    const { licenses, dois } = found.about;
    if (licenses.length) parts.push(element("span", "", licenses.join(", ")));
    if (sources) parts.push(sources);
    else parts.push(...dois.map((doi) => doiLink(doi)));
  }
  if (isLimited) {
    const said = element("span", "dv-credit-problem", t("The daily limit of the {archive} for slides is reached. Details load slowly.", { archive: NAME }));
    said.setAttribute("role", "status");
    parts.push(said);
  }
  // The list of sources is the same element each time: it stays open, and has the focus again.
  const focused = sources && sources.contains(document.activeElement) ? document.activeElement : null;
  credit.replaceChildren(...parts, ...stateParts(storage, { held, problem }));
  if (focused) focused.focus();
}

/**
 * -> {storage, studyUid, credit, showSeries(session)}. series: one that is asked for by its UID, and never held back. dicomweb: the service that slides' tiles
 * come from; null: they are looked for in the buckets.
 */
export function idcStudy({ studyUid, series = null, api = API, dicomweb = DICOMWEB, retryMs, limits }) {
  const credit = element("div", "dv-credit");
  let state = null; // the last one
  let isLimited = false;
  let sources = null; // the list of them, for a study with several
  const say = () => state && show(credit, studyUid, files, state, { isLimited, sources });
  const listSources = (all, titles) => {
    const made = sourceList(all, titles);
    made.open = !!sources && sources.open;
    sources = made;
  };
  const frames = dicomweb && frameService({
    url: String(dicomweb).replace(/\/+$/, ""), retryMs,
    onLimit() {
      isLimited = true;
      say();
    },
  });
  const files = fileStudies({
    asked: series,
    limits,
    archive: {
      async find(uid, signal) {
        const [found, wasm] = await Promise.all([studyOf(api, uid, { signal, retryMs }), loadWasmModule()]);
        this.wasm = wasm;
        if (!found) return found;
        for (const own of found.series) own.files = (stop) => listFiles(own, { signal: stop, retryMs });
        const { sources: all } = found.about;
        if (all.length > 1) {
          listSources(all, new Map());
          // The study doesn't wait for the titles.
          titlesOf(api, all, { signal, retryMs }).then((titles) => {
            listSources(all, titles);
            say();
          }, () => {});
        }
        return found;
      },
      read: (file, from, to, signal) => readFile(file, from, to, { signal, retryMs }),
      ...(frames ? { frames: (own, sop, indexes, signal) => frames(studyUid, own, sop, indexes, signal) } : {}),
      head(bytes, isWhole) {
        return readHead(this.wasm, bytes, isWhole);
      },
    },
    text: {
      get notFound() { return t("The {archive} has no such study", { archive: NAME }); },
      get full() { return t("The browser has no room left for more of this study. A private window has less room than a normal one."); },
      get missing() { return t("The {archive} doesn't have this file", { archive: NAME }); },
      get failed() { return t("The {archive} didn't answer", { archive: NAME }); },
      get list() { return t("The study is incomplete: not all of its images could be listed."); },
    },
    onState(now) {
      state = now;
      say();
    },
  });
  return {
    storage: files,
    studyUid,
    credit,
    /** The series that was asked for on the whole screen. One that isn't an image, or isn't of the study, leaves the screen as it is. */
    async showSeries(session) {
      if (!series || !files.hasImages(series)) return;
      const { screens: [own] } = session.layout.get();
      await session.layout.set({ screens: [{ screenId: own ? own.screenId : "main", rows: 1, cols: 1, panes: [{ series, view: "stack" }] }] });
    },
  };
}
