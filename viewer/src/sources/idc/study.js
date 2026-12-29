// A study of the Imaging Data Commons as a StudyStorage: its files come from the archive's public buckets (../buckets.js), and `credit` says where the study is
// from and under which license, what of it isn't loaded, and what went wrong.
import "../../viewer/i18n.js";
import { loadWasmModule } from "../../core/decode/wasm-module.js";
import { STORAGE, listFiles, readFile } from "../buckets.js";
import { readHead } from "../file-head.js";
import { fileStudies } from "../file-study.js";
import { element, linkTo, stateParts } from "../panel-parts.js";
import { API, studyOf } from "./api.js";

const { t } = globalThis.DVI18n;

export const NAME = "Imaging Data Commons";
const PORTAL = "https://viewer.imaging.datacommons.cancer.gov/v3/viewer/?StudyInstanceUIDs=";

/** The servers that the browser asks: for a page's `connect-src`. */
export const connect = Object.freeze([new URL(API).origin, STORAGE]);

// The line in the status bar. The texts are in the viewer's language once it is loaded, so nothing is made before the study is asked for.
function show(credit, study, storage, { found, held, problem }) {
  const parts = [linkTo(PORTAL + study, [NAME, found ? found.about.collections.join(", ") : ""].filter(Boolean).join(": "))];
  if (found) {
    const { licenses, dois } = found.about;
    if (licenses.length) parts.push(element("span", "", licenses.join(", ")));
    for (const doi of dois) parts.push(linkTo(`https://doi.org/${doi}`, doi));
  }
  credit.replaceChildren(...parts, ...stateParts(storage, { held, problem }));
}

/** -> {storage, studyUid, credit, showSeries(session)}. series: one that is asked for by its UID, and never held back. */
export function idcStudy({ studyUid, series = null, api = API, retryMs, limits }) {
  const credit = element("div", "dv-credit");
  const files = fileStudies({
    asked: series,
    limits,
    archive: {
      async find(uid, signal) {
        const [found, wasm] = await Promise.all([studyOf(api, uid, { signal, retryMs }), loadWasmModule()]);
        this.wasm = wasm;
        if (found) for (const own of found.series) own.files = (stop) => listFiles(own, { signal: stop, retryMs });
        return found;
      },
      read: (file, from, to, signal) => readFile(file, from, to, { signal, retryMs }),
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
    onState: (state) => show(credit, studyUid, files, state),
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
