// The language of the viewer's words (src/viewer/i18n.js): the host's config.language and config.messages, read when the
// viewer is mounted. Only the catalog of that language is loaded, as a script beside this module (CSP `script-src
// 'self'`, and from disk too: the build for a page opened from disk has them in classic/messages/). English loads
// nothing. A catalog that can't be loaded is named on the console and the viewer is English: it never keeps the study
// from opening.
//
// The markup (markup.js) is English; translate(element) puts its texts and the attributes people read (title,
// aria-label, placeholder, alt) in the language. An element with translate="no" is left as it is, with what it holds.
import "../viewer/i18n.js";
import { loadAll } from "./loading.js";

const DVI18n = globalThis.DVI18n;

/** The package's catalogs: tag -> its file, from here. A new language is a line here and its file in src/messages/. */
export const CATALOGS = Object.freeze({
  "es-419": "../messages/es-419.js",
  // Drafts, not reviewed yet.
  "fr-CA": "../messages/fr-CA.js",
  "pt-BR": "../messages/pt-BR.js",
});
/** The languages the viewer has, English first. */
export const LANGUAGES = Object.freeze(["en", ...Object.keys(CATALOGS)]);

const LIMIT_MS = 60 * 1000;
const loaded = new Set();

const addressOf = (file) => new URL(file, import.meta.url).href;

async function loadCatalog(tag, host, signal) {
  if (loaded.has(tag)) return;
  const make = (src) => host.appendChild(Object.assign(document.createElement("script"), { src }));
  const [script] = await loadAll([addressOf(CATALOGS[tag])], make, { signal, limitMs: LIMIT_MS });
  script.remove();
  loaded.add(tag);
}

/**
 * Takes the language of `config` (the host's, as given to mount): loads its catalog, if there is one, into `host` (an
 * element of the page). Never rejects. -> the language in use.
 */
export async function useLanguage(config, host, signal = null) {
  const given = config && typeof config === "object" ? config : {};
  const tag = typeof given.language === "string" ? given.language : null;
  const messages = given.messages && typeof given.messages === "object" ? given.messages : null;
  const found = tag && DVI18n.match(tag, Object.keys(CATALOGS));
  if (found) {
    try {
      await loadCatalog(found, host, signal);
    } catch (error) {
      if (signal && signal.aborted) throw error;
      console.warn(`[viewer] the ${found} catalog could not be loaded, the viewer is in English: ${error.message}`);
    }
  }
  return DVI18n.use(tag, messages);
}

/** English again, as when no viewer was mounted. */
export function leaveLanguage() {
  DVI18n.use(null);
}

const ATTRIBUTES = ["title", "aria-label", "placeholder", "alt"];
/** The words of a text node or attribute: its key (white space folded), and the space around it. */
const keyOf = (text) => text.trim().replace(/\s+/g, " ");

function translateText(node) {
  const text = node.nodeValue;
  const key = keyOf(text);
  if (!/\p{L}/u.test(key)) return;
  const done = DVI18n.t(key);
  if (done === key) return;
  const [lead] = /^\s*/.exec(text);
  const [tail] = /\s*$/.exec(text);
  node.nodeValue = lead + done + tail;
}

/** The markup's texts in the language, in place: `root` is an element, a fragment or a template's content. */
export function translate(root) {
  if (!DVI18n.translating()) return; // English, with no message of the host's: the markup is as it is
  const walk = (node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) translateText(child);
      else if (child.nodeType === 1) {
        if (child.getAttribute("translate") === "no") continue;
        for (const name of ATTRIBUTES) {
          const value = child.getAttribute(name);
          if (value === null) continue;
          const key = keyOf(value);
          if (!/\p{L}/u.test(key)) continue;
          const done = DVI18n.t(key);
          if (done !== key) child.setAttribute(name, done);
        }
        if (child.localName === "template") walk(child.content);
        else if (child.localName !== "script" && child.localName !== "style") walk(child);
      }
    }
  };
  walk(root);
}
