/**
 * Versions of one record (a measurement, a key image, the report) that came from several places: which was made from
 * which, by no clock. Plain data; nothing here knows the study, the parts or the draft's form.
 *
 * history: what a version was made from, and itself last: [token, ...]. A token is the hash of what the record says
 * (markToken, reportToken); "-<token>" is the deletion of that version. A record that is changed back to what it was,
 * or made again after its deletion, has the same token a second time: the second one is another state than the first.
 * One version is later than another when its history has the other's last state and not the other way round. Of two
 * that don't know of each other neither is later: both are kept. Two that say the same are one.
 * notes: {<record id>: [{h: history, at: ms, saved?}]}: what isn't there to be seen, and is said therefore: a deletion
 * (saved: the study says it too, so it speaks of drafts only), or a saved version whose history the study can't tell.
 *
 * Nothing is ever told from a record that is missing.
 *
 * Global `DVRecordVersions` (classic script, before measurement-save.js; module.exports in node):
 *   hashOf(text) | markToken(m) | reportToken(r) | versionId(id, token) | rootOf(id)
 *   lastOf(h) | isDeletion(h) | extend(h, token) | deleted(h) | knows(h, other) | relation(a, b) | join(h, other)
 *   mergeVersions(list, notes, unite) | isOver(notes, version) | notesOf(notes, root) | mergeNotes(a, b)
 *   notesLeft(notes, versions) | fresh(notes, now) | lineage(objects, notes) | deletionsOf(v, gone, notes)
 *   createLedger()
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVRecordVersions = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // How long a note is kept for a viewer that still has the record.
  const EXPIRE_MS = 7 * 24 * 3600 * 1000;
  const MAX_HISTORY = 200;
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

  // ---- what a record says ----

  /** 53 bits of `text`, as a word of digits and small letters. */
  function hashOf(text) {
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charCodeAt(i);
      a = Math.imul(a ^ ch, 2654435761);
      b = Math.imul(b ^ ch, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  }

  const r3 = (v) => Math.round(Number(v) * 1000) / 1000;

  /** Of a measurement as a stored object or a draft has it: the same before and after it was stored. */
  function markToken(m) {
    const cal =
      isObj(m.cal) && m.cal.calibrated && m.cal.colMm > 0 && m.cal.rowMm > 0 ? [m.cal.colMm, m.cal.rowMm] : null;
    const points = (Array.isArray(m.points) ? m.points : []).map((p) => Array.from(p || [], r3));
    const where = [m.sop || "", m.series || "", m.allFrames ? "all" : m.frame || 1, m.space === "patient" ? "patient" : "image"];
    return hashOf(JSON.stringify([m.type, points, (typeof m.text === "string" ? m.text : "").slice(0, 256), ...where, cal]));
  }

  /** Of a report {findings, impression, measurementIds: the chosen ones, or null: not chosen}. */
  function reportToken(r) {
    const ids = Array.isArray(r.measurementIds) ? r.measurementIds.map(String).sort() : null;
    return hashOf(JSON.stringify([String(r.findings || ""), String(r.impression || ""), ids]));
  }

  // ---- ids ----

  /** The id of a version of record `id` beside another one that has the id itself: the same wherever it is made. */
  const versionId = (id, token) => `${rootOf(id)}~v${token}`;
  /** The record that a version is one of. */
  const rootOf = (id) => String(id).replace(/(~v[0-9a-z]+)+$/, "");

  // ---- histories ----

  const lastOf = (h) => h[h.length - 1];
  const count = (h, token) => h.reduce((n, t) => n + (t === token ? 1 : 0), 0);
  const isDeletion = (h) => h.length > 0 && lastOf(h)[0] === "-";
  const extend = (h, token) => (h.length && lastOf(h) === token ? h : [...h, token].slice(-MAX_HISTORY));
  const deleted = (h) => (!h.length || isDeletion(h) ? h : extend(h, `-${lastOf(h)}`));
  /** Whether `h` has the last state of `other`. */
  const knows = (h, other) => other.length > 0 && count(h, lastOf(other)) >= count(other, lastOf(other));

  /** "same" (they say the same) | "after" (a is the later one) | "before" | "beside". */
  function relation(a, b) {
    if (!a.length || !b.length) return a.length ? "after" : b.length ? "before" : "same";
    if (lastOf(a) === lastOf(b)) return "same";
    const [after, before] = [knows(a, b), knows(b, a)];
    return after === before ? "beside" : after ? "after" : "before";
  }

  // `out` with every state of `h` that it lacks.
  function addStates(out, h) {
    const seen = [];
    for (const token of h) {
      seen.push(token);
      if (count(out, token) < count(seen, token)) out.push(token);
    }
    return out;
  }

  /** `h`, which now knows all that `other` does and says what it said: the later one of the two. */
  function join(h, other) {
    if (!h.length) return other.slice();
    const last = lastOf(h);
    const rest = other.length && lastOf(other) === last ? other.slice(0, -1) : other;
    return [...addStates(h.slice(0, -1), rest), last].slice(-MAX_HISTORY);
  }

  // ---- notes ----

  const notesOf = (notes, root) =>
    (isObj(notes) && Array.isArray(notes[root]) ? notes[root] : []).filter(
      (n) => isObj(n) && Array.isArray(n.h) && n.h.length,
    );

  /** Whether `version` ({root, h}) is one that was deleted, or replaced by a saved one. */
  const isOver = (notes, { root, h }) => notesOf(notes, root).some((n) => relation(n.h, h) === "after");

  function mergeNotes(a, b) {
    const out = {};
    for (const root of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
      const left = [];
      for (const n of [...notesOf(a, root), ...notesOf(b, root)]) {
        const same = left.findIndex((m) => relation(m.h, n.h) === "same");
        if (same >= 0) {
          const m = left[same];
          const saved = m.saved || n.saved;
          left[same] = { h: join(m.h, n.h), at: Math.max(m.at || 0, n.at || 0), ...(saved ? { saved: true } : {}) };
          continue;
        }
        if (left.some((m) => relation(m.h, n.h) === "after")) continue;
        for (let i = left.length - 1; i >= 0; i -= 1) if (relation(n.h, left[i].h) === "after") left.splice(i, 1);
        left.push(n);
      }
      if (left.length) out[root] = left;
    }
    return out;
  }

  /** The notes that no version ({root, h}) is later than. */
  function notesLeft(notes, versions) {
    const out = {};
    for (const root of Object.keys(notes || {})) {
      const own = versions.filter((v) => v.root === root);
      const left = notesOf(notes, root).filter((n) => !own.some((v) => relation(v.h, n.h) === "after"));
      if (left.length) out[root] = left;
    }
    return out;
  }

  /** The notes that are still kept. */
  function fresh(notes, now) {
    const out = {};
    for (const root of Object.keys(notes || {})) {
      const left = notesOf(notes, root).filter((n) => !(now - (n.at || 0) > EXPIRE_MS));
      if (left.length) out[root] = left;
    }
    return out;
  }

  /** `h` of a stored version, with what notes tell of the saved versions in it. */
  function told(h, list) {
    let out = h;
    for (const n of list)
      if (!isDeletion(n.h) && (lastOf(out) === lastOf(n.h) || knows(out, n.h))) out = join(out, n.h);
    return out;
  }

  // ---- versions ----

  /**
   * Versions ({root, h, ...}) without those that another one or a note is later than; of two that say the same the
   * first, as unite(first, other) -> what to put there. The order stays.
   */
  function mergeVersions(list, notes, unite = (first) => first) {
    const left = new Map(); // root -> versions
    for (const v of list) {
      if (isOver(notes, v)) continue;
      if (!left.has(v.root)) left.set(v.root, []);
      const there = left.get(v.root);
      const same = there.findIndex((o) => relation(o.h, v.h) === "same");
      if (same >= 0) {
        there[same] = { ...unite(there[same], v), h: join(there[same].h, v.h) };
        continue;
      }
      if (there.some((o) => relation(o.h, v.h) === "after")) continue;
      for (let i = there.length - 1; i >= 0; i -= 1) if (relation(v.h, there[i].h) === "after") there.splice(i, 1);
      there.push(v);
    }
    return [...left.values()].flat();
  }

  // ---- stored objects ----

  /**
   * One person's stored objects [{sop, save, supersedes: [sop], versions: [{root, token, at?, ...}], deleted?: [{root,
   * token}]}], replaced ones and tombstones too -> {heads, gone, inForce, there, named}. deleted: what the object's
   * save deleted, wherever that was (each object of a save says it all).
   *   heads: the versions in the objects that nothing names as superseded [{...version, h, sops: the objects it is in,
   *     again}], but for those that another one was made from. again: a save that is in force has deleted it, and this
   *     one didn't know.
   *   gone: [{root, h, sops}]: what a save in force has deleted, one of several versions too.
   *   inForce: the SOP Instance UIDs that nothing names, tombstones too.
   *   there: every version in those, each by itself [{...version, h, sops: [sop]}].
   *   named: Set of what any object names.
   * The objects of one save are one step in the history. `notes` tell more of it.
   */
  function lineage(objects, notes) {
    const steps = new Map(); // save -> {objects, all: the steps before it, state}
    const stepOf = new Map(); // sop -> step
    for (const o of objects) {
      const key = o.save || o.sop;
      if (!steps.has(key)) steps.set(key, { objects: [], all: null, state: null });
      steps.get(key).objects.push(o);
      stepOf.set(o.sop, steps.get(key));
    }
    const named = new Set();
    for (const o of objects) {
      for (const sop of o.supersedes) if (!stepOf.has(sop) || stepOf.get(sop) !== stepOf.get(o.sop)) named.add(sop);
    }
    const namedBy = (step) =>
      step.objects.flatMap((o) => o.supersedes).filter((sop) => stepOf.has(sop) && stepOf.get(sop) !== step);
    // The steps before one, those before them too.
    const beforeOf = (step) => {
      if (step.all) return step.all;
      step.all = new Set(); // (one that names itself over others: cut here)
      const all = new Set();
      for (const sop of namedBy(step)) for (const s of [stepOf.get(sop), ...beforeOf(stepOf.get(sop))]) all.add(s);
      step.all = all;
      return all;
    };
    // What there is of each record after this step: {versions: Map root -> Map token -> history, gone: Map root ->
    // [history]}.
    const stateOf = (step) => {
      if (step.state) return step.state;
      step.state = { versions: new Map(), gone: new Map() };
      const was = new Map(); // root -> Map token -> history, in what it replaced
      const gone = new Map();
      const names = namedBy(step);
      for (const sop of names) {
        // What it replaced itself: not what one of those had replaced already.
        if (names.some((other) => other !== sop && beforeOf(stepOf.get(other)).has(stepOf.get(sop)))) continue;
        const before = stateOf(stepOf.get(sop));
        for (const [root, list] of before.gone) gone.set(root, [...(gone.get(root) || []), ...list]);
        for (const { root, token } of stepOf.get(sop).objects.find((o) => o.sop === sop).versions) {
          if (!was.has(root)) was.set(root, new Map());
          const h = before.versions.get(root).get(token);
          const there = was.get(root).get(token);
          was.get(root).set(token, there ? join(there, h) : h);
        }
      }
      const now = new Map();
      for (const v of step.objects.flatMap((o) => o.versions))
        now.set(v.root, (now.get(v.root) || new Set()).add(v.token));
      for (const root of new Set([...was.keys(), ...gone.keys(), ...now.keys()])) {
        const next = nextState(was.get(root) || new Map(), gone.get(root) || [], [...(now.get(root) || [])]);
        step.state.versions.set(root, next.versions);
        step.state.gone.set(root, next.gone);
      }
      // What the save says it deleted, also of objects that it doesn't name (its object for them may not be stored).
      for (const { root, token } of step.objects.flatMap((o) => (Array.isArray(o.deleted) ? o.deleted : []))) {
        if (step.state.versions.has(root) && step.state.versions.get(root).has(token)) continue;
        const list = step.state.gone.get(root) || [];
        if (list.some((h) => lastOf(h) === `-${token}`)) continue;
        const holder = objects.find(
          (o) => stepOf.get(o.sop) !== step && o.versions.some((v) => v.root === root && v.token === token),
        );
        const states = holder && stateOf(stepOf.get(holder.sop)).versions.get(root);
        step.state.gone.set(root, [...list, deleted((states && states.get(token)) || [token])]);
      }
      return step.state;
    };
    const there = [];
    const gone = [];
    const inForce = objects.filter((o) => !named.has(o.sop)).map((o) => o.sop);
    for (const step of steps.values()) {
      const here = step.objects.filter((o) => !named.has(o.sop));
      if (!here.length) continue;
      const state = stateOf(step);
      for (const o of here) {
        for (const v of o.versions)
          there.push({ ...v, h: told(state.versions.get(v.root).get(v.token), notesOf(notes, v.root)), sops: [o.sop] });
      }
      for (const [root, list] of state.gone) {
        for (const h of list) gone.push({ root, h: told(h, notesOf(notes, root)), sops: here.map((o) => o.sop) });
      }
    }
    // A saved deletion hides the version that it names wherever it is, also in a save that kept it unchanged without
    // knowing of the deletion: keeping is no decision about it. A version made after it, or beside it, stays.
    const heads = mergeVersions(there, null, (first, other) => ({
      ...(String(other.at || "") > String(first.at || "") ? other : first),
      sops: [...first.sops, ...other.sops],
    })).filter((v) => !deletionsOf(v, gone, notes).length);
    return { heads, gone, inForce, there, named };
  }

  // One record in a save: what it was (was: Map token -> history; gone: the histories of its deletions) and the tokens
  // it has now. What a new version was made from is not said in the objects: from those that went, else from what those
  // that stayed came from. -> {versions: Map token -> history, gone}
  function nextState(was, gone, now) {
    const versions = new Map();
    const all = (list) => list.reduce((h, other) => (h.length ? join(other, h) : other), []);
    const went = [...was].filter(([token]) => !now.includes(token)).map(([, h]) => h);
    for (const token of now) {
      const h = was.get(token);
      const over = gone.filter((d) => !h || relation(d, h) === "after");
      if (h) versions.set(token, over.length ? extend(join(all(over), h), token) : h);
      else {
        const from = went.length
          ? went
          : [...was.values()].map((stays) => stays.slice(0, -1)).filter((stays) => stays.length);
        // New in this step: another state than all it was made from, also when it says what the last of them said.
        versions.set(token, [...all([...over, ...from]), token].slice(-MAX_HISTORY));
      }
    }
    const after = (h) => [...versions.values()].some((v) => relation(v, h) === "after");
    // One that went without a later one was deleted.
    const deletions = went.filter((h) => !after(h)).map(deleted);
    return { versions, gone: [...gone.filter((h) => !after(h)), ...deletions] };
  }

  /** The histories of the saved deletions (lineage's gone, and notes) that know version `v`. */
  function deletionsOf(v, gone, notes) {
    const saved = notesOf(notes, v.root).filter((n) => n.saved && isDeletion(n.h));
    return [...gone.filter((g) => g.root === v.root), ...saved]
      .map((d) => d.h)
      .filter((h) => relation(h, v.h) === "after");
  }

  // ---- what a save part keeps of it ----

  /**
   * The notes of one part, of one user: `own` (what the user deleted here; saved: carried out) and what drafts told
   * (other windows' deletions and saved versions); and which states a draft had, as only those can be somewhere else.
   */
  function createLedger() {
    let own = {};
    let heard = {};
    // The histories that drafts had: a saved version that was made from one of them has that one's too.
    let learned = {};
    const drafted = new Set();
    const stateKey = (root, token) => `${root}\n${token}`;
    const deletions = (notes, root) => notesOf(notes, root).filter((n) => isDeletion(n.h));
    const ledger = {
      clear() {
        own = {};
        heard = {};
        learned = {};
        drafted.clear();
      },
      own: () => own,
      notes: () => mergeNotes(own, heard),
      /** A draft's version: not saved, so it only tells what it was made from. */
      learn(root, h) {
        const list = notesOf(learned, root);
        if (h.length > 1 && !list.some((n) => n.h.join() === h.join())) learned[root] = [...list, { h }];
      },
      /** For lineage: the notes, and what drafts told of how a version came about. */
      told: () => {
        const notes = ledger.notes();
        return Object.fromEntries(
          [...new Set([...Object.keys(notes), ...Object.keys(learned)])].map((root) => [
            root,
            [...notesOf(notes, root), ...notesOf(learned, root)],
          ]),
        );
      },
      deletions: (root) => deletions(ledger.notes(), root).map((n) => n.h),
      /** The user deleted what `h` is the history of. */
      remove(root, h, at) {
        own = mergeNotes(own, { [root]: [{ h: deleted(h), at }] });
      },
      /** The notes that these versions are later than go. -> whether any did */
      withdraw(versions) {
        const before = JSON.stringify(own);
        own = notesLeft(own, versions);
        return JSON.stringify(own) !== before;
      },
      /** The deletion by the user that knows version `v`, or undefined. */
      deletionOf: (v) => deletions(own, v.root).find((n) => relation(n.h, v.h) === "after"),
      /** Whether the user has deleted it, and no save has carried that out. */
      hides: (v) => deletions(own, v.root).some((n) => !n.saved && relation(n.h, v.h) === "after"),
      /** A deletion that the study has too is done. */
      settle(heads, gone) {
        for (const root of Object.keys(own)) {
          for (const n of deletions(own, root)) {
            if (n.saved || heads.some((v) => v.root === root && relation(n.h, v.h) === "after")) continue;
            const token = lastOf(n.h);
            if (gone.some((g) => g.root === root && count(g.h, token) >= count(n.h, token))) n.saved = true;
          }
        }
      },
      hear(notes) {
        heard = mergeNotes(heard, notes);
      },
      /** The notes of a draft that is opened: what is deleted there and not saved is the user's here too. */
      open(notes) {
        ledger.hear(notes);
        for (const root of Object.keys(notes || {})) {
          for (const n of notesOf(notes, root)) {
            ledger.inDraft(root, ...n.h);
            if (isDeletion(n.h) && !n.saved) own = mergeNotes(own, { [root]: [{ ...n }] });
          }
        }
      },
      /** A draft has these states of `root`. */
      inDraft(root, ...tokens) {
        for (const token of tokens) drafted.add(stateKey(root, token));
      },
      hadDraft: (root, token) => drafted.has(stateKey(root, token)),
      /** What other windows said that is later than `v`: a note, or undefined. */
      laterNote: (v) => notesOf(heard, v.root).find((n) => relation(n.h, v.h) === "after"),
      /** Versions that the drafts say are saved, or there again: [{root, h}]. */
      heardVersions: () =>
        Object.keys(heard).flatMap((root) =>
          notesOf(heard, root)
            .filter((n) => !isDeletion(n.h))
            .map((n) => ({ root, h: n.h })),
        ),
    };
    return ledger;
  }

  return {
    EXPIRE_MS,
    hashOf,
    markToken,
    reportToken,
    versionId,
    rootOf,
    lastOf,
    isDeletion,
    extend,
    deleted,
    knows,
    relation,
    join,
    notesOf,
    isOver,
    mergeVersions,
    mergeNotes,
    notesLeft,
    fresh,
    told,
    lineage,
    deletionsOf,
    count,
    createLedger,
  };
});
