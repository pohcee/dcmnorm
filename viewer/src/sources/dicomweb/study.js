// A study of a DICOMweb server as a StudyStorage (../file-study.js), and `credit`: which server it is from, and what is to be said of it.
import "../../viewer/i18n.js";
import { Access, checkAuth } from "../access.js";
import { fileStudies } from "../file-study.js";
import { element, stateParts } from "../panel-parts.js";
import { readObject, studyOf } from "./api.js";

const { t } = globalThis.DVI18n;

/** url: up to "/studies". -> {url, name, access, request, retryMs} */
export function serverOf({ url, auth, name, retryMs }, who = "dicomweb") {
  let at;
  try {
    at = new URL(url, globalThis.document ? document.baseURI : undefined);
  } catch {
    throw new TypeError(`${who}: url is the address of a DICOMweb server`);
  }
  if (!/^https?:$/.test(at.protocol) || at.search || at.hash) throw new TypeError(`${who}: url is the address of a DICOMweb server, up to "/studies"`);
  const access = new Access(checkAuth(auth, who), [at.origin]);
  return { url: at.href.replace(/\/+$/, ""), name: name || at.host, access, request: access.request, retryMs };
}

export function studyFrom(server, { studyUid, limits }) {
  const credit = element("div", "dv-credit");
  const { access, name } = server;
  let state = { held: [], problem: null };
  const show = () => credit.replaceChildren(element("span", "", name), ...stateParts(files, state, access));
  let off = () => {};
  const files = fileStudies({
    limits,
    archive: {
      find: (uid, signal) => {
        off();
        off = access.subscribe(show);
        signal.addEventListener("abort", off, { once: true });
        return studyOf(server, uid, { signal });
      },
      whole: (file, signal) => readObject(server, file, signal),
    },
    text: {
      get notFound() { return t("The {archive} has no such study", { archive: name }); },
      get missing() { return t("The {archive} doesn't have this file", { archive: name }); },
      get failed() { return t("The {archive} didn't answer", { archive: name }); },
      get denied() { return t("You may not read this from {archive}", { archive: name }); },
      get list() { return t("The study is incomplete: not all of its images could be listed."); },
    },
    onState: (now) => {
      state = now;
      show();
    },
  });
  return { storage: files, studyUid, credit };
}

/** One study of a DICOMweb server, for `mount` without the start screen -> {storage, studyUid, credit}. */
export function dicomwebStudy({ url, auth, name, studyUid, retryMs, limits }) {
  if (typeof studyUid !== "string" || !studyUid) throw new TypeError("dicomwebStudy: studyUid is needed");
  return studyFrom(serverOf({ url, auth, name, retryMs }, "dicomwebStudy"), { studyUid, limits });
}
