/**
 * The outbox of the save controller (study-save.js, "on its way to the server"): what a sink queued and isn't at the server yet, as
 * plain data. Nothing here knows the study, the parts or the sink; everything is a function of what it is given.
 *
 * item: {sop, study, series, kind, part (its save part; null: an image, a registration, a host's object), user (whose it is), state,
 * error, supersedes, marker, records, ids (the measurements in it), kept (what its part wants back), object (the StoredObject; null
 * when its bytes are gone), at (when its state was last said, ms), listedAt, unsure, unseen, shown}
 *   state: "sending" (given to a store() that has not answered), "queued" (safe on this computer, says the sink), "failed", or
 *     "stored" (at the server, but the draft has its work as unsaved yet and the study may not list it: kept without its bytes,
 *     so that the next save replaces it)
 *   listedAt: since when the storage lists a queued one of an earlier session (ms; 0: it doesn't)
 *   unsure: "failed" only because the viewer was gone before store() had answered
 *   unseen: of an earlier session, not known to have arrived; shown: an unseen one that the study doesn't have, shown from the
 *     draft's copy
 * In the draft ({v: 2, users: {<user>: entry}}) an entry has its user's items as `outbox` and, as `clean`,
 * the names of the parts that are in it only as they were sent.
 *
 * Global `DVStudyOutbox` (classic script, before study-save.js; module.exports in node):
 *   partOfSet(set) | statusOf(said) | withHidden(items, sops, each) | toDraft(item) | fromDraft(given, user, study)
 *   pruned(entry) | mergeOutboxes(entries, stored, items, gone) | applyToDraft(raw, said) | cutOutboxes(entries, keeps) | onItsWay(item)
 *   | unexpired(entry, now)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVStudyOutbox = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ERROR_CHARS = 200;
  // How long the bytes of an object are kept that the storage lists and the host says nothing of.
  const LISTED_MS = 7 * 24 * 3600 * 1000;
  const STATES = ["sending", "queued", "failed", "stored"];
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

  /** Whether the reader is told that it is being saved. */
  const onItsWay = (item) => (item.state === "queued" || item.state === "sending") && !item.listedAt;

  // ---- in the draft ----

  function base64(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }
  const stamp = (v) => (Number.isFinite(v) ? v : 0);
  const bytesOf = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

  /** An item as the draft has it. */
  function toDraft(item) {
    const { sop, study, series, kind, part, state, error, supersedes, marker, records, ids, kept, object, at, listedAt, unsure } = item;
    if (object && !item.text) item.text = base64(object.bytes);
    return {
      sop, study, series, kind, part, state, error, supersedes, marker, records, ids, kept, at: at || 0,
      ...(listedAt ? { listedAt } : {}), ...(unsure ? { unsure: true } : {}), ...(object ? { bytes: item.text, path: object.suggestedPath } : {}),
    };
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
      sop, study: given.study || study, series: given.series, kind: given.kind, part: given.part || null, user,
      state: STATES.includes(given.state) ? given.state : "queued",
      error: String(given.error || ""), supersedes: list(given.supersedes), marker: isObj(given.marker) ? given.marker : {}, records: given.records || null, ids: list(given.ids),
      kept: given.kept || null, object, text: object ? given.bytes : undefined, unseen: true, at: stamp(given.at), listedAt: stamp(given.listedAt), unsure: !!given.unsure,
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

  /** A stored entry without what has been at the server for long; null when nothing is left. */
  function unexpired(entry, now) {
    const items = Array.isArray(entry.outbox) ? entry.outbox : [];
    const left = items.filter((item) => !isObj(item) || item.state !== "stored" || now - stamp(item.at) <= LISTED_MS);
    return left.length === items.length ? entry : pruned({ ...entry, outbox: left });
  }

  /**
   * Every user's items into the entries about to be written: this session's (`items`: Map sop -> item), and what another tab's are in
   * `stored` (Map user -> stored items), but for those that are `gone` (gone(sop)). Of one that both have, the bytes are whoever's has
   * them, and the state is the one said last: this session's item takes it too. -> the items that changed by that
   */
  function mergeOutboxes(entries, stored, items, gone) {
    const all = [...items.values()];
    const changed = [];
    for (const user of new Set([...stored.keys(), ...all.map((item) => item.user)])) {
      const others = (stored.get(user) || []).filter((item) => !gone(item.sop));
      const own = all.filter((item) => item.user === user);
      for (const item of own) {
        const other = others.find((o) => o.sop === item.sop);
        if (!other) continue;
        if (!item.object && typeof other.bytes === "string" && item.state !== "stored") fill(item, other);
        if (stamp(other.at) <= stamp(item.at) || !STATES.includes(other.state)) continue;
        Object.assign(item, { state: other.state, error: String(other.error || ""), at: stamp(other.at), listedAt: stamp(other.listedAt), unsure: !!other.unsure });
        if (other.state === "stored") Object.assign(item, { object: null, text: undefined });
        changed.push(item);
      }
      const have = new Set(own.map((item) => item.sop));
      const list = [...others.filter((item) => !have.has(item.sop)), ...own.map(toDraft)];
      if (!list.length && !entries[user]) continue;
      const entry = pruned({ ...(entries[user] || { parts: {}, changedAt: Date.now() }), outbox: list });
      if (entry) entries[user] = entry;
      else delete entries[user];
    }
    return changed;
  }

  /** What a stored item has and this session's lacks: its bytes, and what is read from them. */
  function fill(item, given) {
    const whole = fromDraft(given, item.user, item.study);
    if (!whole.object) return;
    for (const key of ["object", "text", "series", "kind", "records", "ids", "kept", "supersedes", "marker"]) item[key] = whole[key];
  }

  /**
   * The entries with only those items that keeps(item) says; an entry with nothing left in it goes. -> {entries, less: whether any was
   * left out}
   */
  function cutOutboxes(entries, keeps) {
    const list = dict();
    let less = false;
    for (const [user, entry] of Object.entries(entries)) {
      const had = entry.outbox || [];
      const items = had.filter(keeps);
      if (items.length === had.length) {
        list[user] = entry;
        continue;
      }
      less = true;
      const left = { ...entry, outbox: items };
      if (!items.length) delete left.outbox;
      // A part that isn't known any more to be on its way is unsaved work.
      if (Array.isArray(left.clean)) left.clean = left.clean.filter((name) => items.some((item) => item.part === name));
      if (left.clean && !left.clean.length) delete left.clean;
      if (items.length || Object.keys(left.parts).length || left.previousReport || left.downloaded) list[user] = left;
    }
    return { entries: list, less };
  }

  /**
   * A stored draft after what was said of its items. `said`: Map sop -> {state, error, at} with state "sending" | "queued" | "failed" |
   * "stored" | "gone" (it is dropped, and what its part has of it is unsaved). -> the draft to write (null: nothing is left), or
   * undefined: unchanged
   */
  function applyToDraft(raw, said) {
    const users = dict();
    let changed = false;
    for (const [user, entry] of Object.entries(raw.users)) {
      const items = isObj(entry) && Array.isArray(entry.outbox) ? entry.outbox : [];
      const clean = isObj(entry) && Array.isArray(entry.clean) ? entry.clean : [];
      let touched = false;
      const next = [];
      for (const item of items) {
        const word = isObj(item) ? said.get(item.sop) : null;
        if (!word || (word.state === item.state && String(word.error || "") === String(item.error || ""))) {
          next.push(item);
          continue;
        }
        if (item.state === "stored" && word.state !== "gone") {
          next.push(item); // the last word
          continue;
        }
        touched = true;
        if (word.state === "gone") continue;
        const { bytes, path, listedAt, unsure, ...rest } = item; // eslint-disable-line no-unused-vars
        const now = { ...rest, state: word.state, error: String(word.error || ""), at: stamp(word.at), ...(word.unsure ? { unsure: true } : {}) };
        if (word.state !== "stored") next.push({ ...now, ...(bytes === undefined ? {} : { bytes, path }) });
        else if (item.part && !clean.includes(item.part)) next.push(now);
      }
      const left = touched ? pruned({ ...entry, outbox: next }) : entry;
      changed = changed || touched;
      if (left) users[user] = left;
    }
    if (!changed) return undefined;
    return Object.keys(users).length ? { ...raw, users } : null;
  }

  return { LISTED_MS, partOfSet, statusOf, withHidden, onItsWay, toDraft, fromDraft, fill, pruned, unexpired, mergeOutboxes, cutOutboxes, applyToDraft };
});
