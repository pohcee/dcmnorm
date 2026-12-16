// The files of the viewer that come with an element of their own: its styles and its classic scripts. One that is
// refused is asked for once more; when it's refused again, or nothing came for a minute (waiting.js), loading ends with
// an Error with the code DV_LOAD_FAILED. The next call asks again.
import { LOAD_FAILED } from "../errors.js";
import { PAUSE_MS, silentError, watchSilence } from "../core/waiting.js";

export const nameOf = (url) => /[^/]+$/.exec(url.split("?")[0])[0];
export const loadFailed = (message) => Object.assign(new Error(message), { code: LOAD_FAILED });
const refused = (what) => loadFailed(`the viewer's ${what} could not be loaded`);

const pause = (signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, PAUSE_MS);
    if (!signal) return;
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

// Waits until each of `elements` is loaded or refused, and no longer than the silence lasts. -> the refused ones.
function answers(elements, whatOf, { signal, limitMs }) {
  return new Promise((resolve, reject) => {
    const waiting = new Set(elements);
    const bad = [];
    const done = (settle, value) => {
      watch.stop();
      if (signal) signal.removeEventListener("abort", onAbort);
      settle(value);
    };
    const watch = watchSilence({
      limitMs,
      onSilent: () => done(reject, loadFailed(silentError(`the viewer's ${whatOf([...waiting][0])}`, limitMs).message)),
    });
    const onAbort = () => done(reject, signal.reason);
    if (signal) signal.addEventListener("abort", onAbort);
    for (const element of elements) {
      const answered = (isLoaded) => () => {
        if (!waiting.delete(element)) return;
        if (!isLoaded) bad.push(element);
        watch.heard();
        if (!waiting.size) done(resolve, bad);
      };
      element.onload = answered(true);
      element.onerror = answered(false);
    }
  });
}

// A browser keeps what it was told of a preload for as long as the page lives, a refusal too: after one, or a silence,
// the file is asked for under another address.
const failures = new Map(); // url -> how often
function addressOf(url) {
  if (!failures.has(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}again=${failures.get(url)}`;
}

/**
 * Loads every one of `urls`: make(address) puts the element for one on the page and gives it. signal: ends it, and
 * rejects with its reason. whatOf(url): its name in an error. limitMs: of the silence.
 * @returns {Promise<Element[]>} the elements, in the order of `urls`
 */
export async function loadAll(urls, make, { signal = null, whatOf = nameOf, limitMs } = {}) {
  const made = new Map(); // url -> element
  const urlOf = (element) => urls.find((url) => made.get(url) === element);
  const load = async (list) => {
    if (signal) signal.throwIfAborted();
    for (const url of list) made.set(url, make(addressOf(url)));
    const waited = list.map((url) => made.get(url));
    const bad = (await answers(waited, (element) => whatOf(urlOf(element)), { signal, limitMs })).map(urlOf);
    for (const url of bad) failed(url);
    return bad;
  };
  const failed = (url) => {
    failures.set(url, (failures.get(url) || 0) + 1);
    made.get(url).remove();
  };
  try {
    let bad = await load(urls);
    if (bad.length) {
      await pause(signal);
      bad = await load(bad);
    }
    if (bad.length) throw refused(whatOf(bad[0]));
    return urls.map((url) => made.get(url));
  } catch (error) {
    for (const element of made.values()) element.remove();
    throw error;
  }
}

/**
 * Loads the files behind `urls` and does nothing with them (`as`: "script" | "style"), which can be ended at any time:
 * a script or style sheet with a request of its own can't. opts: loadAll's. -> the addresses under which they are there
 * now, each for one element.
 */
export async function preload(urls, as, host, opts) {
  if (!document.createElement("link").relList.supports("preload")) return urls;
  const make = (href) => host.appendChild(Object.assign(document.createElement("link"), { rel: "preload", as, href }));
  const links = await loadAll(urls, make, opts);
  for (const link of links) link.remove();
  return links.map((link) => link.href);
}
