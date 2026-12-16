/**
 * Versions of one record (a measurement, a key image, the report) that came from two places: which is the later one, by no clock,
 * and what becomes of two that don't know of each other. Plain data; nothing here knows the study, the parts or the draft's form.
 *
 * rev: {<who>: n}: how often each viewer changed the record (a viewer has an id of its own per opening, and counts each version of a
 * record by itself), and {<storedIn(id, SOP Instance UID)>: 1} for a stored object that a change started from. One version is later than another when its rev has all of the other's; when each
 * has something that the other lacks, neither knows of the other, and both are kept.
 * gone: {<record id>: {rev, at}}: deletions, which are versions too; at (ms): when, for EXPIRE_MS only.
 *
 * Global `DVRecordVersions` (classic script, before measurement-save.js; module.exports in node):
 *   versionId(id, what) | rootOf(id) | storedIn(id, sop) | has(a, b) | join(a, b) | order(a, b) | isGone(gone, version) | joinGone(a, b) | fresh(gone, now) |
 *   mergeRecords(a, b, gone, content)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVRecordVersions = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // How long a deletion is remembered for a viewer that still has the record.
  const EXPIRE_MS = 7 * 24 * 3600 * 1000;
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

  function hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    return h.toString(36);
  }

  /** The id of a version of record `id` that can't have that id itself: the same wherever it is made. `what`: the object it is in. */
  const versionId = (id, what) => `${id}~s${hash(String(what))}`;

  // A draft's two versions of one record, told apart: "<id>~d<hash>". They stay versions of that record, as whoever has the older
  // copy knows it by the record's own id.
  const draftId = (id, rev) => `${id}~d${hash(JSON.stringify(Object.entries(rev).sort(([x], [y]) => (x < y ? -1 : 1))))}`;
  /** The record that a draft's version is one of. */
  const rootOf = (id) => String(id).replace(/~d[0-9a-z]+$/, "");

  /** How counters name record `id` as it is in stored object `sop`: two versions of one record can be in the same object. */
  const storedIn = (id, sop) => (rootOf(id) === String(id) ? sop : `${sop}#${id}`);
  const savedAs = (v) => (v.gsps ? storedIn(v.id, v.gsps) : null);

  const countOf = (rev, who) => (isObj(rev) && Number.isFinite(rev[who]) ? rev[who] : 0);
  /** Whether `a` has all that `b` has. */
  const has = (a, b) => Object.keys(b || {}).every((who) => countOf(a, who) >= countOf(b, who));
  function join(a, b) {
    const out = { ...(a || {}) };
    for (const who of Object.keys(b || {})) out[who] = Math.max(countOf(a, who), countOf(b, who));
    return out;
  }

  // What a draft without counters says of its order: when the record last changed.
  const revOf = (v) => (isObj(v.rev) ? v.rev : v.at ? { time: v.at } : {});

  /**
   * Of two versions {id, rev?, at?, gsps?: the object it is stored in, unchanged}: "after" (a is the later one) | "before" | "same" |
   * "beside". A change made from a stored object is later than what is in it, and knows nothing of what is in another.
   */
  function order(a, b) {
    const [ra, rb] = [revOf(a), revOf(b)];
    const [sa, sb] = [savedAs(a), savedAs(b)];
    if (sa && sb && sa !== sb && (a.gsps === b.gsps || !(Object.keys(ra).length && Object.keys(rb).length))) return "beside";
    const unknown = (saved, rs, rx) => !!saved && !Object.keys(rs).length && Object.keys(rx).some((who) => who !== "time") && !countOf(rx, saved);
    if ((unknown(sa, ra, rb) && !sb) || (unknown(sb, rb, ra) && !sa)) return "beside";
    const after = has(ra, rb) || (!!sb && countOf(ra, sb) > 0);
    const before = has(rb, ra) || (!!sa && countOf(rb, sa) > 0);
    if (after && before) return "same";
    return after ? "after" : before ? "before" : "beside";
  }

  /** Whether `version` ({id, rev?, at?, gsps?}) is one that was deleted: the deletion knew of it. */
  function isGone(gone, version) {
    const g = isObj(gone) ? gone[rootOf(version.id)] : null;
    if (!isObj(g) || !isObj(g.rev)) return false;
    const rev = revOf(version);
    const saved = savedAs(version);
    if (saved && !Object.keys(rev).length) return countOf(g.rev, saved) > 0;
    return has(g.rev, rev) || (!!saved && countOf(g.rev, saved) > 0);
  }

  function joinGone(a, b) {
    const out = { ...(a || {}) };
    for (const [id, g] of Object.entries(b || {})) {
      if (isObj(g)) out[id] = isObj(out[id]) ? { rev: join(out[id].rev, g.rev), at: Math.max(out[id].at || 0, g.at || 0) } : g;
    }
    return out;
  }

  /** The deletions that are still remembered. */
  const fresh = (gone, now) => Object.fromEntries(Object.entries(gone || {}).filter(([, g]) => isObj(g) && !(now - (g.at || 0) > EXPIRE_MS)));

  /**
   * Two lists of versions [{id, record, rev, at, gsps}] as one: of each record the latest version, or all that don't know of each
   * other, the first list's first. Those have an id each, and all but one say whose version they are (record.versionOf).
   * content(record): what makes two versions the same thing. -> [{...version, from: "a" | "b"}]
   */
  function mergeRecords(a, b, gone, content) {
    const byRoot = new Map(); // record id -> the versions left
    const add = (given, from) => {
      if (isGone(gone, given)) return;
      const root = rootOf(given.id);
      if (!byRoot.has(root)) byRoot.set(root, []);
      const left = byRoot.get(root);
      let v = { ...given, from };
      for (const other of left.slice()) {
        const alike = content(other.record) === content(v.record);
        let is = order(v, other);
        if (alike && (is === "same" || is === "beside")) {
          // One thing, whoever made it: what is in the study is saved.
          const rev = join(revOf(other), revOf(v));
          if (!other.gsps && v.gsps) Object.assign(other, v, { id: other.id });
          if (Object.keys(rev).length) other.rev = rev;
          return;
        }
        // Counters that say "the same" of two that aren't, which no viewer writes: what is unsaved, else by their times.
        if (is === "same") is = !v.gsps === !other.gsps ? ((v.at || 0) > (other.at || 0) ? "after" : "before") : v.gsps ? "before" : "after";
        if (is === "before") return;
        if (is === "after") left.splice(left.indexOf(other), 1);
      }
      left.push(v);
    };
    for (const v of a) add(v, "a");
    for (const v of b) add(v, "b");
    const out = [];
    const used = new Set([...byRoot.values()].flat().filter((v) => v.from === "a").map((v) => v.id));
    for (const [root, left] of byRoot) {
      for (const v of left) {
        if (v.from === "b") {
          let id = v.id;
          if (used.has(id)) id = v.gsps ? versionId(root, v.gsps) : draftId(root, revOf(v));
          while (used.has(id)) id += "~";
          used.add(id);
          if (id !== v.id) v.id = id;
        }
        if (left.length > 1 && v.id !== root && !v.record.versionOf) v.record = { ...v.record, versionOf: root };
        if (v.record.id !== v.id) v.record = { ...v.record, id: v.id };
        out.push(v);
      }
    }
    return out;
  }

  return { EXPIRE_MS, versionId, rootOf, storedIn, has, join, order, isGone, joinGone, fresh, mergeRecords };
});
