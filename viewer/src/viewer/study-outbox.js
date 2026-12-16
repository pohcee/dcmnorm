/**
 * The outbox of the save controller (study-save.js, "on its way to the server"): what a sink queued and isn't at the server yet, as
 * plain data. Nothing here knows the study, the parts or the sink; everything is a function of what it is given.
 *
 * item: {sop, study, series, kind, part, user, state, error, supersedes, marker, records, ids, kept, object, unseen, shown}, as
 * study-save.js describes it. In the draft ({v: 2, users: {<user>: entry}}) an entry has its user's items as `outbox` and, as `clean`,
 * the names of the parts that are in it only as they were sent.
 *
 * Global `DVStudyOutbox` (classic script, before study-save.js; module.exports in node):
 *   partOfSet(set) | statusOf(said) | withHidden(items, sops, each) | toDraft(item) | fromDraft(given, user, study)
 *   pruned(entry) | mergeOutboxes(entries, stored, items, gone) | applyToDraft(raw, change) | cutOutboxes(entries, keeps)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVStudyOutbox = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ERROR_CHARS = 200;
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  // User key -> entry without inherited keys: a user named "__proto__" is an entry like any other.
  const dict = () => Object.create(null);

  /** The save part whose objects have this marker set, or null (an image, a registration). */
  const partOfSet = (set) => (/^gsps:/.test(set) ? "measurements" : set === "kos" ? "keyImages" : set === "sr" || set === "pdf" ? "report" : null);

  /** -> {sop, state, error} of what a host said, or null. */
  function statusOf(said) {
    const sop = said && typeof said.sopInstanceUid === "string" ? said.sopInstanceUid : "";
    if (!sop || (said.state !== "stored" && said.state !== "failed")) return null;
    return { sop, state: said.state, error: said.state === "failed" ? String(said.error || "it could not be stored").slice(0, ERROR_CHARS) : "" };
  }

  /**
   * `sops`, and what the ones among them that aren't at the server yet (`items`: Map sop -> item) were to supersede: if those never
   * arrive, the object that is built now still replaces it. each(hidden, by)
   */
  function withHidden(items, sops, each) {
    const out = [...new Set(sops)];
    if (!items || !items.size) return out;
    for (const sop of out) {
      for (const hidden of (items.get(sop) || { supersedes: [] }).supersedes) {
        if (out.includes(hidden)) continue;
        out.push(hidden);
        if (each) each(hidden, sop);
      }
    }
    return out;
  }

  // ---- in the draft ----

  function base64(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }
  const bytesOf = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

  /** An item as the draft has it. */
  function toDraft(item) {
    const { sop, study, series, kind, part, state, error, supersedes, marker, records, ids, kept, object } = item;
    if (object && !item.text) item.text = base64(object.bytes);
    return { sop, study, series, kind, part, state, error, supersedes, marker, records, ids, kept, ...(object ? { bytes: item.text, path: object.suggestedPath } : {}) };
  }

  /** A stored item, into a session of `study`. */
  function fromDraft(given, user, study) {
    const sop = String(given.sop);
    const list = (v) => (Array.isArray(v) ? v.map(String) : []);
    let object = null;
    try {
      if (typeof given.bytes === "string") object = { kind: given.kind, sopInstanceUid: sop, studyUid: given.study, seriesUid: given.series, bytes: bytesOf(given.bytes), suggestedPath: String(given.path || "") };
    } catch (error) {
      object = null;
    }
    return {
      sop, study: given.study || study, series: given.series, kind: given.kind, part: given.part || null, user, state: given.state === "failed" ? "failed" : "queued",
      error: String(given.error || ""), supersedes: list(given.supersedes), marker: isObj(given.marker) ? given.marker : {}, records: given.records || null, ids: list(given.ids),
      kept: given.kept || null, object, text: object ? given.bytes : undefined, unseen: !!object,
    };
  }

  /** A stored entry without what is there only for items that are gone; null when nothing is left. */
  function pruned(entry) {
    const items = Array.isArray(entry.outbox) ? entry.outbox : [];
    const left = { ...entry, parts: { ...entry.parts } };
    if (Array.isArray(entry.clean)) {
      left.clean = entry.clean.filter((name) => items.some((item) => item.part === name));
      for (const name of entry.clean) if (!left.clean.includes(name)) delete left.parts[name];
      if (!left.clean.length) delete left.clean;
    }
    if (!items.length) delete left.outbox;
    return items.length || Object.keys(left.parts).length || left.previousReport || left.downloaded ? left : null;
  }

  /**
   * Every user's items into the entries about to be written: this session's (`items`: Map sop -> item), and what another tab's are in
   * `stored` (Map user -> stored items), but for those that are `gone` (a Set).
   */
  function mergeOutboxes(entries, stored, items, gone) {
    const all = [...items.values()];
    for (const user of new Set([...stored.keys(), ...all.map((item) => item.user)])) {
      const own = all.filter((item) => item.user === user);
      const have = new Set(own.map((item) => item.sop));
      const list = [...(stored.get(user) || []).filter((item) => !have.has(item.sop) && !gone.has(item.sop)), ...own.map(toDraft)];
      if (!list.length && !entries[user]) continue;
      const entry = pruned({ ...(entries[user] || { parts: {}, changedAt: Date.now() }), outbox: list });
      if (entry) entries[user] = entry;
      else delete entries[user];
    }
  }

  /** The entries with only those items that keeps(item) says. -> {entries, less: whether any was left out} */
  function cutOutboxes(entries, keeps) {
    const list = dict();
    let less = false;
    for (const [user, entry] of Object.entries(entries)) {
      const items = (entry.outbox || []).filter(keeps);
      less = less || items.length < (entry.outbox || []).length;
      list[user] = items.length === (entry.outbox || []).length ? entry : { ...entry, outbox: items };
      if (!items.length && entry.outbox) {
        delete list[user].outbox;
        delete list[user].clean;
      }
    }
    return { entries: list, less };
  }

  /** A stored draft after a host's word on one of its items (statusOf's). -> the draft to write (null: nothing is left), or undefined: unchanged */
  function applyToDraft(raw, said) {
    const users = dict();
    let changed = false;
    for (const [user, entry] of Object.entries(raw.users)) {
      const items = isObj(entry) && Array.isArray(entry.outbox) ? entry.outbox : [];
      if (!items.some((item) => isObj(item) && item.sop === said.sop)) {
        users[user] = entry;
        continue;
      }
      changed = true;
      const next = said.state === "stored" ? items.filter((item) => item.sop !== said.sop) : items.map((item) => (item.sop === said.sop ? { ...item, state: "failed", error: said.error } : item));
      const left = pruned({ ...entry, outbox: next });
      if (left) users[user] = left;
    }
    if (!changed) return undefined;
    return Object.keys(users).length ? { ...raw, users } : null;
  }

  return { partOfSet, statusOf, withHidden, toDraft, fromDraft, pruned, mergeOutboxes, cutOutboxes, applyToDraft };
});
