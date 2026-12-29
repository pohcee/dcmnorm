// The Cloud Healthcare API on the start screen: a DICOM store is a DICOMweb server (../dicomweb). Without a store of the page's, the reader names a project and
// chooses one of its stores.
import "../../viewer/i18n.js";
import { Access } from "../access.js";
import { renderSearch } from "../dicomweb/panel.js";
import { serverOf, studyFrom } from "../dicomweb/study.js";
import { behindSignIn, element, fill, labelled, select, statusLine, submitButton, textField } from "../panel-parts.js";
import { json } from "../requests.js";

const { t } = globalThis.DVI18n;
const ORIGIN = "https://healthcare.googleapis.com";
const API = `${ORIGIN}/v1`;
const NAME = "Cloud Healthcare API";
const SCOPE = "https://www.googleapis.com/auth/cloud-healthcare"; // there is none for reading alone: what an account may do is said by its roles
const STORE = /^projects\/[^/]+\/locations\/[^/]+\/datasets\/[^/]+\/dicomStores\/[^/]+$/;

const last = (name) => name.split("/").pop();

function serverIn(store, auth, retryMs) {
  return serverOf({ url: `${API}/${store.split("/").map(encodeURIComponent).join("/")}/dicomWeb`, auth, name: last(store), retryMs }, "healthcare");
}
function checked({ signIn, store }, who) {
  if (!signIn || typeof signIn.auth !== "function") throw new TypeError(`${who}: signIn is what googleSignIn() gives`);
  if (store !== undefined && !STORE.test(store)) throw new TypeError(`${who}: store is "projects/.../locations/.../datasets/.../dicomStores/..."`);
  return signIn.auth(SCOPE);
}

/** A source for `startScreen.sources`. signIn: googleSignIn()'s. store: the one store to search; without it the reader chooses. */
export function healthcare({ id = "healthcare", label, title, icon = "search", signIn, store, retryMs } = {}) {
  const auth = checked({ signIn, store }, "healthcare");
  const server = store ? serverIn(store, auth, retryMs) : null;
  return {
    id,
    get label() {
      return label || t("Search the {archive}...", { archive: server ? server.name : NAME });
    },
    title: title || (server ? server.name : NAME),
    icon,
    render: (panel, ctx) => (server ? renderSearch(panel, ctx, server) : renderStores(panel, ctx, auth, retryMs)),
  };
}
healthcare.connect = Object.freeze([ORIGIN]);

/** One study of a DICOM store, for `mount` without the start screen. */
export function healthcareStudy({ signIn, store, studyUid, retryMs, limits }) {
  const auth = checked({ signIn, store: store || "" }, "healthcareStudy");
  if (typeof studyUid !== "string" || !studyUid) throw new TypeError("healthcareStudy: studyUid is needed");
  return studyFrom(serverIn(store, auth, retryMs), { studyUid, limits });
}

function renderStores(panel, ctx, auth, retryMs) {
  const access = new Access(auth, [ORIGIN]);
  const root = element("div", "dv-search");
  panel.append(root);

  // All of a list, page by page.
  async function all(path, name, signal) {
    const found = [];
    for (let token = ""; ; ) {
      const answer = await access.request(`${API}/${path}?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`, { signal, retryMs, headers: {}, read: json });
      found.push(...(answer[name] || []).map((one) => one.name));
      token = answer.nextPageToken;
      if (!token) return found;
    }
  }

  behindSignIn(root, access, ctx.signal, () => {
    const form = element("form", "dv-search-form");
    const project = textField("text", { required: true });
    const line = element("div", "dv-search-line");
    line.append(labelled(t("Google Cloud project"), project), submitButton(t("Show its stores")));
    const steps = element("div", "dv-search-filters");
    form.append(line, steps);
    const status = statusLine();
    const search = element("div");
    root.append(form, status, search);
    let stop = new AbortController();

    // The choice of one of `path`'s, then what `next` does with it. One that is alone is chosen.
    async function choose(name, path, field, next, at) {
      for (const old of [...steps.children].slice(at)) old.remove();
      search.replaceChildren();
      stop.abort();
      const mine = (stop = new AbortController());
      const signal = AbortSignal.any([ctx.signal, mine.signal]);
      status.textContent = t("Searching...");
      try {
        const found = await all(path, name, signal);
        if (signal.aborted) return;
        status.textContent = found.length ? "" : t("There is none here, or you may not see it.");
        if (!found.length) return;
        const control = select([["", t("Choose...")]]);
        fill(control, found.map((one) => [one, last(one)]));
        steps.append(labelled(field, control));
        control.addEventListener("change", () => control.value && next(control.value));
        if (found.length === 1) {
          control.value = found[0];
          next(found[0]);
        } else control.focus();
      } catch (error) {
        if (!signal.aborted) status.textContent = `${t("The {archive} didn't answer", { archive: NAME })} (${error.message})`;
      }
    }
    // The search ends when another store is chosen.
    let shown = null;
    const show = (store) => {
      if (shown) shown.abort();
      shown = new AbortController();
      search.replaceChildren();
      renderSearch(search, { ...ctx, signal: AbortSignal.any([ctx.signal, shown.signal]) }, serverIn(store, auth, retryMs));
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      choose("locations", `projects/${encodeURIComponent(project.value.trim())}/locations`, t("Location"), (location) =>
        choose("datasets", `${location}/datasets`, t("Dataset"), (dataset) =>
          choose("dicomStores", `${dataset}/dicomStores`, t("DICOM store"), show, 2), 1), 0);
    });
    project.focus();
  });
}
