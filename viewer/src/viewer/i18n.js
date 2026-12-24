/**
 * DVI18n - the language of the viewer's words: the toolbar, menus, tooltips, dialogs, messages, the HUD's labels,
 * keyboard help and aria labels. The English text is the key; a text that a catalog doesn't have is shown in English.
 *
 *   t(text, params) -> string
 *       `text` (always a plain literal, test/i18n.test.js checks it) in the language, `{name}` replaced by params.name
 *   tn(one, other, n, params) -> string
 *       the form for the number n (Intl.PluralRules of the language), `{n}` is n; params as t's
 *   use(tag, messages) -> the language taken: the catalog's tag, else "en"; with messages of the host's, `tag` itself
 *       the language (a BCP 47 tag) and the host's messages (English text -> its translation, or an object of plural
 *       forms for a tn's `one`), which come before the catalog's. "en" or none: English, with the host's messages.
 *       A language without a catalog but with the host's messages is theirs alone (its plural rules are Intl's).
 *       One of the host's that isn't text, or is blank, or isn't of the kind the catalog has (text or plural forms), is
 *       left out: the catalog's stands
 *   add(tag, messages)
 *       a catalog: what src/messages/<tag>.js calls when it is loaded
 *   match(tag, tags) -> one of tags or null: the same tag (case aside), else one of the same language ("es-MX" ->
 *       "es-419"); "en..." and anything unknown -> null
 *   language() -> the language in use ("en" without a catalog)
 *   translating() -> whether any text is other than English: a catalog, or the host's messages
 *   share() -> { language, messages }; adopt(shared): another window of the viewer (a second screen's page) speaks as
 *       the window that owns it, without loading anything
 *
 * What t() and tn() return for a text is never blank, whatever a catalog or the host has for it: a refusal that is shown
 * to a person is told from none by its text in several places. No decision may read a word of it.
 *
 * English costs nothing: without a catalog t() is the text with its params. What is a datum (DICOM values, tag
 * keywords, modality and orientation letters, units, codes, stored names) and the console's and thrown errors' text
 * never go through t().
 *
 * Classic script (UMD): globalThis.DVI18n in every case, also module.exports in node. ES modules import it for that.
 */
(function (root, factory) {
  const api = factory();
  root.DVI18n = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const catalogs = Object.create(null); // tag -> messages
  let current = "en";
  let messages = null; // the catalog's and the host's, merged; null for English without any of the host's
  let rules = null; // Intl.PluralRules of the language

  const PLACEHOLDER = /\{(\w+)\}/g;
  const isText = (value) => typeof value === "string" && value.trim() !== "";
  const isForms = (value) => !!value && typeof value === "object" && isText(value.other);
  const fill = (text, params) =>
    params ? text.replace(PLACEHOLDER, (all, name) => (Object.hasOwn(params, name) ? String(params[name]) : all)) : text;

  function t(text, params) {
    const translated = messages && messages[text];
    return fill(isText(translated) ? translated : text, params);
  }

  function tn(one, other, n, params) {
    const all = params ? { ...params, n } : { n };
    const forms = messages && messages[one];
    if (isForms(forms)) {
      if (!rules) rules = new Intl.PluralRules(current);
      const form = forms[rules.select(n)];
      return fill(isText(form) ? form : forms.other, all);
    }
    return fill(n === 1 ? one : other, all);
  }

  function match(tag, tags) {
    if (typeof tag !== "string" || !tag.trim()) return null;
    const asked = tag.trim().toLowerCase();
    const same = tags.find((known) => known.toLowerCase() === asked);
    if (same) return same;
    const language = asked.split(/[-_]/)[0];
    if (language === "en") return null;
    return tags.find((known) => known.toLowerCase().split("-")[0] === language) || null;
  }

  function add(tag, given) {
    catalogs[tag] = given;
  }

  const isMessages = (value) => !!value && typeof value === "object" && !Array.isArray(value);

  // The catalog's and the host's messages in one: what the host has is taken where it can be used.
  function merged(catalog, own) {
    const all = Object.assign(Object.create(null), catalog);
    for (const [text, given] of Object.entries(own || {})) {
      const isUsable = isText(given) || isForms(given);
      if (isUsable && (!all[text] || typeof all[text] === typeof given)) all[text] = given;
    }
    return all;
  }

  // A tag that Intl knows, for a host's own messages in a language without a catalog: its plural forms.
  const known = (tag) => {
    try {
      return Intl.PluralRules.supportedLocalesOf([tag]).length > 0;
    } catch {
      return false;
    }
  };

  function use(tag, given) {
    const found = typeof tag === "string" ? match(tag, Object.keys(catalogs)) : null;
    const own = isMessages(given) ? given : null;
    current = found || (own && typeof tag === "string" && known(tag.trim()) ? tag.trim() : "en");
    rules = null;
    messages = found || own ? merged(found ? catalogs[found] : null, own) : null;
    return current;
  }

  // Another window of the same viewer (a second screen's page, src/surface/index.js) speaks as the one that owns it.
  const share = () => ({ language: current, messages });
  function adopt(shared) {
    if (!shared || typeof shared.language !== "string") return;
    current = shared.language;
    messages = shared.messages && typeof shared.messages === "object" ? shared.messages : null;
    rules = null;
  }

  return { t, tn, use, add, match, share, adopt, language: () => current, translating: () => messages !== null };
});
