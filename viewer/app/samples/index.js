// The samples of the published page (page.js): made-up studies with segmentations and a parametric map, for who has none at hand. They are made in the
// page when one is asked for (worker.js), so nothing is downloaded for them but their code.
import { FileListProvider } from "../../src/core/providers/index.js";
import { ROOT } from "./write.js";
import { words } from "./words.js";

export const SAMPLES = Object.freeze(["organs", "flow", "plan", "slide"]);

const element = (name, className, text) => Object.assign(document.createElement(name), className ? { className } : {}, text ? { textContent: text } : {});
const withQuery = (name, value) => {
  const url = new URL(location.href);
  if (value) url.searchParams.set(name, value);
  else url.searchParams.delete(name);
  url.hash = "";
  return url.href;
};
/** The page without a sample. */
export const plainPage = () => withQuery("sample", null);

/** The sample as a provider of its files. */
export function sampleProvider(id) {
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(new FileListProvider(data.files.map(({ name, bytes }) => new File([bytes], name.replace("/", "-"))))));
    worker.onerror = () => reject(new Error("the sample could not be made"));
    worker.postMessage(id);
  }).finally(() => worker.terminate());
}

// Where most of the segments are to be seen: the number of the image in the series.
const FIRST = Object.freeze({ organs: [1, 31], plan: [2, 60], flow: [4, 30] });

// Until the segments are listed: planes and 3D at the same time would keep a computer without a graphics card from saying what they are.
const listed = (session) => new Promise((resolve) => {
  const isThere = () => session.segmentations.list().length + session.parametricMaps.list().length > 0;
  if (isThere()) return resolve();
  const offs = ["segmentations-changed", "parametric-maps-changed"].map((name) => session.on(name, () => isThere() && done()));
  const late = setTimeout(done, 20000);
  function done() {
    clearTimeout(late);
    for (const off of offs) off();
    resolve();
  }
});

// Without a graphics card the browser works planes and 3D out by itself, which takes it a minute.
function isSlow() {
  const { DV } = globalThis;
  const { eligible, renderer } = DV.probeGpuTextureCapabilities();
  return !eligible || DV.classifyGpuRenderer(renderer) === "software";
}

/**
 * The slice with its segments, and the planes and 3D where there are room and a graphics card for them ("MPR / 3D" opens them all the same); a slide
 * is there as it is.
 */
export async function showSample(session, id) {
  await listed(session);
  if (!FIRST[id]) return;
  const [n, image] = FIRST[id];
  const series = `${ROOT}.${n}.1`;
  const stack = { series, sop: `${series}.${image}`, view: "stack" };
  const isWide = innerWidth >= 900 && !isSlow();
  const { screens: [own] } = session.layout.get();
  const panes = isWide ? [stack, ...["coronal", "sagittal", "3d"].map((view) => ({ series, view }))] : [stack];
  await session.layout.set({ screens: [{ screenId: own ? own.screenId : "main", rows: isWide ? 2 : 1, cols: isWide ? 2 : 1, panes }] });
}

function links(text, current) {
  const list = element("span", "page-sample-links");
  for (const id of SAMPLES) {
    if (id === current) continue;
    const link = element("a", "", text[id].name);
    link.href = withQuery("sample", id);
    link.dataset.sample = id;
    list.append(link);
  }
  return list;
}

/** On the start screen: what else can be opened. */
export function offerSamples(root, language) {
  const next = root.querySelector("#local-start-choose");
  if (!next || root.querySelector(".page-samples")) return;
  const text = words(language);
  const offer = element("p", "page-samples");
  offer.append(element("span", "", text.offer), links(text));
  next.append(offer);
}

/** Above the viewer: what the sample is and what to try, until it is closed. -> {say(text)} */
export function sampleBar(id, language) {
  const text = words(language);
  const bar = element("section", "page-sample-bar");
  bar.setAttribute("aria-label", text[id].name);
  const about = element("div", "page-sample-about");
  const status = element("span", "", text.making);
  status.setAttribute("role", "status");
  about.append(element("strong", "", text[id].name), status);
  const tips = element("ul");
  tips.append(...text[id].tips.map((tip) => element("li", "", tip)));
  const more = element("div", "page-sample-more");
  more.append(element("span", "", text.others), links(text, id));
  const own = element("a", "", text.own);
  own.href = plainPage();
  more.lastChild.append(own);
  const close = element("button", "page-sample-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", text.close);
  close.addEventListener("click", () => {
    bar.remove();
    document.body.classList.remove("has-sample-bar");
  });
  bar.append(about, tips, more, close);
  document.body.classList.add("has-sample-bar");
  document.body.prepend(bar);
  return { made: () => (status.textContent = text.about), failed: (error) => (status.textContent = `${text.failed} (${error.message})`) };
}
