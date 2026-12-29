// Google Cloud Storage on the start screen: the folders of a public bucket, and the studies in their files. There is no sign-in: only what a bucket shows to anybody.
import "../../viewer/i18n.js";
import { loadWasmModule } from "../../core/decode/wasm-module.js";
import { STORAGE, listFiles, listFolder, readFile } from "../buckets.js";
import { readHead } from "../file-head.js";
import { fileStudies } from "../file-study.js";
import { button, countText, element, labelled, rowOf, sizeText, stateParts, statusLine, submitButton, textField } from "../panel-parts.js";
import { studiesIn } from "./bucket-studies.js";

const { t, tn } = globalThis.DVI18n;
const NAME = "Cloud Storage";
const MOST = 5000; // files of a folder that are looked at: each is a request

/** "gs://bucket/folder", "bucket/folder", or the console's address of one -> {bucket, prefix}, null: it is none. */
export function placeOf(text) {
  let own;
  try {
    own = text.trim().replace(/^https:\/\/console\.cloud\.google\.com\/storage\/browser\/(?:_details\/)?([^?;#]+).*$/, (_, path) => decodeURIComponent(path)).replace(/^gs:\/\//, "");
  } catch {
    return null; // a "%" that escapes nothing
  }
  const [, bucket, path = ""] = /^([a-z0-9][a-z0-9._-]{1,220}[a-z0-9])(?:\/(.*))?$/.exec(own) || [];
  if (!bucket) return null;
  return { bucket, prefix: path.replace(/^\/+/, "") };
}
const asFolder = (prefix) => (prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix);

/**
 * A source for `startScreen.sources`. bucket, prefix: the only place that is shown; without a bucket the reader names one.
 */
export function gcs({ id = "gcs", label, title = NAME, icon = "cloud", bucket, prefix = "", retryMs } = {}) {
  if (bucket !== undefined && !placeOf(bucket)) throw new TypeError("gcs: bucket is a bucket's name");
  if (typeof prefix !== "string" || (prefix && !bucket)) throw new TypeError("gcs: prefix is a folder of `bucket`");
  const root = bucket ? { bucket, prefix: asFolder(prefix) } : null;
  return {
    id,
    get label() {
      return label || bucket || NAME;
    },
    get about() {
      return t("A public bucket");
    },
    title,
    icon,
    render: (panel, ctx) => renderBucket(panel, ctx, { root, retryMs }),
  };
}
gcs.connect = Object.freeze([STORAGE]);

function studyIn({ found, place, options }) {
  const credit = element("div", "dv-credit");
  let wasm;
  const files = fileStudies({
    archive: {
      async find(uid) {
        wasm = await loadWasmModule();
        return uid === found.study ? { summary: {}, series: found.series } : null;
      },
      read: (file, from, to, signal) => readFile(file, from, to, { ...options, signal }),
      head: (bytes, isWhole) => readHead(wasm, bytes, isWhole),
    },
    text: {
      get notFound() { return t("The {archive} has no such study", { archive: NAME }); },
      get full() { return t("The browser has no room left for more of this study. A private window has less room than a normal one."); },
      get missing() { return t("The {archive} doesn't have this file", { archive: NAME }); },
      get failed() { return t("The {archive} didn't answer", { archive: NAME }); },
      get denied() { return t("You may not read this from {archive}", { archive: NAME }); },
      get list() { return t("The study is incomplete: not all of its images could be listed."); },
    },
    onState: (state) => credit.replaceChildren(element("span", "", `${NAME}: ${place.bucket}`), ...stateParts(files, state)),
  });
  return { storage: files, studyUid: found.study, credit };
}

function renderBucket(panel, ctx, { root, retryMs }) {
  const options = { retryMs };
  const top = element("div", "dv-search");
  panel.append(top);
  const address = textField("text", { required: true, placeholder: "gs://bucket/folder" });
  const form = element("form", "dv-search-form");
  const line = element("div", "dv-search-line");
  line.append(labelled(t("Bucket or folder"), address), submitButton(t("Show")));
  form.append(line);
  const where = element("div", "dv-search-path");
  const status = statusLine();
  const actions = element("div", "dv-search-line");
  const list = element("div", "dv-search-results");
  top.append(...(root ? [] : [form]), where, status, actions, list);

  let stop = new AbortController();
  // Ends what was asked before -> the signal of what is asked now.
  const begin = () => {
    stop.abort();
    stop = new AbortController();
    actions.replaceChildren();
    return AbortSignal.any([ctx.signal, stop.signal]);
  };
  const failed = (error) => {
    const said = error.status === 401 || error.status === 403 ? t("You may not read this from {archive}", { archive: NAME })
      : error.status === 404 ? t("There is no such bucket") : t("The {archive} didn't answer", { archive: NAME });
    status.textContent = `${said} (${error.message})`;
  };

  function showPath(place) {
    const from = root ? root.prefix : "";
    const crumbs = [button(place.bucket, () => show({ ...place, prefix: from }), "btn btn-link btn-sm")];
    let prefix = from;
    for (const name of place.prefix.slice(from.length).split("/").filter(Boolean)) {
      prefix += `${name}/`;
      const to = prefix;
      crumbs.push(" / ", button(name, () => show({ ...place, prefix: to }), "btn btn-link btn-sm"));
    }
    where.replaceChildren(...crumbs);
  }

  async function show(place, page = "") {
    const signal = begin();
    if (!page) list.replaceChildren();
    showPath(place);
    if (!root) address.value = `gs://${place.bucket}/${place.prefix}`;
    status.textContent = t("Searching...");
    try {
      const { folders, files, next } = await listFolder(place, { ...options, signal, page });
      if (signal.aborted) return;
      const name = (path) => path.slice(place.prefix.length);
      list.append(
        ...folders.map((prefix) => rowOf({ name: name(prefix) }, () => show({ ...place, prefix }))),
        ...files.map((file) => rowOf({ name: name(file.name), corner: sizeText(file.size) }, () => open(place, [file]))),
      );
      const isEmpty = !list.childElementCount;
      status.textContent = isEmpty ? t("There is nothing here, or you may not see it.") : "";
      if (!isEmpty) actions.append(button(t("Open the studies in this folder"), () => open(place, null), "btn btn-primary"));
      if (next) actions.append(button(t("More files"), () => show(place, next), "btn btn-default"));
    } catch (error) {
      if (!signal.aborted) failed(error);
    }
  }

  // files: null: all of the folder's, and of those in it.
  async function open(place, files) {
    const signal = begin();
    const back = button(t("Back to the files"), () => show(place), "btn btn-default");
    list.replaceChildren();
    actions.append(back);
    status.textContent = t("Searching...");
    try {
      const listed = files || await listFiles(place, { ...options, signal, most: MOST });
      const all = listed.slice(0, MOST);
      const wasm = await loadWasmModule();
      signal.throwIfAborted();
      const { studies, other } = await studiesIn(all, {
        ...options, signal, wasm, onRead: (n) => (status.textContent = t("Reading file {n} of {count}...", { n, count: all.length })),
      });
      if (signal.aborted) return;
      const start = (found) => {
        const { storage, studyUid, credit } = studyIn({ found, place, options });
        ctx.open({ storage, studyUid, credit }).catch(() => {}); // the start screen says it, over this panel
      };
      status.textContent = [
        studies.length ? countText(studies.length, false) : t("No DICOM studies were found there."), other ? tn("{n} other file", "{n} other files", other) : "",
        listed.length > MOST ? t("Only the first {n} files were looked at", { n: MOST }) : "",
      ].filter(Boolean).join(" · ");
      list.replaceChildren(...studies.map((found) => rowOf({
        name: found.name.replaceAll("^", " ").trim() || found.patient || t("(no name)"), corner: globalThis.DVDateFormat.format(found.date), study: found.study,
        facts: [found.patient, found.modalities.join(", "), found.description], size: [tn("{n} image", "{n} images", found.images), sizeText(found.bytes)],
      }, () => start(found))));
      if (studies.length === 1 && listed.length <= MOST) start(studies[0]);
    } catch (error) {
      if (!signal.aborted) failed(error);
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const place = placeOf(address.value);
    if (!place) status.textContent = t("That is no address of a bucket");
    else show({ ...place, prefix: asFolder(place.prefix) });
  });
  if (root) show(root);
  else address.focus();
}
