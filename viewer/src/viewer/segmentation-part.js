/**
 * The save controller's part for the segmentations (study-save.js, "part"): each one that the reader changed is an object of its own.
 *
 * Unsaved: a segmentation of the open study that has something in it and is another than when it was last saved, and a saved one that was
 * deleted or emptied since, for which the next save writes a tombstone. One that code made for reading only is nobody's unsaved work. A
 * save replaces the object that the segmentation was made from, or was saved as last, and no other: two versions that don't know of each other
 * are both in the list.
 *
 * In the draft a segmentation is {id, key, sum, was, base?, saved?, empty?, past?, gone?, prev?}, and its pixels are bytes of their own
 * (segmentation-pack.js; the sink's saveDraftData), under a key that no other bytes ever have:
 *   sum    of the bytes: what this version is      was    the versions that it was made from (`-sum`: that one, deleted)
 *   base   the object that it replaces             saved  the object that it is as it is in; empty: that one is a tombstone
 *   past   earlier objects that it stands for
 *   gone   it was deleted, and its object is still to be                 prev   the last version whose bytes are surely there: {key, sum}
 *
 * Global `DVSegmentationPart` (classic script, after segmentation-pack.js, before study-save.js; module.exports in node):
 *   create(host, of = SEGMENTATIONS) -> the part. host: what study-save.js gives its parts (`host` there). of: whose; the parametric maps that code made
 *   (parametric-map-own.js PART) are saved and drafted just so. Beyond what every part has:
 *     flush(draft) -> Promise<{draft, error}>   the bytes that the draft names are stored: what can be written now, and why not all of it
 *     written(entries)   the stored draft is this now: bytes that it named and doesn't any more go
 *     loaded() -> Promise   what a draft had is here        close()
 */
(function (root, factory) {
  const isNode = typeof module === "object" && module.exports;
  const api = factory(root, isNode ? require("./segmentation-pack.js") : root.DVSegmentationPack);
  if (isNode) module.exports = api;
  else root.DVSegmentationPart = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root, Pack) {
  "use strict";

  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const DV = (root.DV = root.DV || {});
  const MAX_WAS = 20;
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const listOf = (part) => (isObj(part) && Array.isArray(part.list) ? part.list.filter((e) => isObj(e) && e.id && e.key) : []);
  const tokenOf = (e) => `${e.gone ? "-" : ""}${e.sum}`;
  const last = (list) => list[list.length - 1];

  const editor = () => DV.segmentationEditor;
  const SEGMENTATIONS = Object.freeze({
    name: "segmentations",
    prefix: "seg:", // of the marker's set
    store: () => (DV.segmentationEditor ? DV.segmentations : null),
    pack: Pack.pack,
    unpack: Pack.unpack,
    recordOf(studyUid, { model, title, copyOf }, { id }) {
      model.id = id;
      const record = editor().newRecord(studyUid, { grid: model.grid, on: model.on, title, extension: model.extension, id });
      return Object.assign(record, { model, title, copyOf, kind: model.encoding });
    },
    kindOf: (record, isEmpty) => DV.segmentationKindOf(record, isEmpty),
    builderOf: (kind) => ({ rtstruct: "buildStructureSet", ann: "buildAnnotations", surface: "buildSurfaces" })[kind] || "buildSegmentation",
    noSink: "no_seg_sink",
    refOf: (id) => ({ segmentation: id }),
    isBusy: ({ id }) => !!editor() && !!editor().active && editor().active.segmentation === id,
    forget: (record) => editor() && editor().forget(record),
    hold: (name) => editor() && editor().setHeld(name),
    damaged: () => t("A segmentation of your unsaved work could not be read back: it is damaged, or gone from this browser"),
    unread: () => t("Your unsaved segmentations could not be read back from this browser now; open the study again to try once more"),
  });

  function create(host, of = SEGMENTATIONS) {
    const { sink, studyUid } = host.ctx();
    const { store, prefix } = of;
    const me = () => (host.ctx() ? host.ctx().me : "");
    const hasData = typeof sink.saveDraftData === "function" && typeof sink.loadDraftData === "function";

    const states = new Map(); // record -> {version, sum, key, tokens, bytes, isStored, storing, prev, savedSum}
    const ledger = new Map(); // id -> the versions of it that this session had
    const coming = new Map(); // id -> the draft's entry, while its bytes are read
    const listed = new Set(); // the keys that the stored draft named when it was last written or read
    const asSaved = new Set(); // records that a draft says are saved: true once the study, or the outbox, has the object
    let loads = [];
    let turn = 0; // another once what is being read is nobody's any more
    let isQuiet = false; // what changes is no work of the reader's
    let seen = "";

    // ---- the versions ----

    function stateOf(record) {
      if (!states.has(record)) states.set(record, { version: null, extension: null, sum: "", key: "", tokens: [], bytes: null, isStored: false, storing: null, prev: null, savedSum: "" });
      return states.get(record);
    }

    function note(record, token) {
      const { tokens } = stateOf(record);
      if (last(tokens) === token) return;
      if (tokens.includes(token)) tokens.splice(tokens.indexOf(token), 1);
      tokens.push(token);
      if (!ledger.has(record.id)) ledger.set(record.id, new Set());
      ledger.get(record.id).add(token);
    }

    // The bytes of a record as it is now, and what they are.
    function versionOf(record, { gone = false } = {}) {
      const s = stateOf(record);
      const { version, extension = null } = record.model;
      // Whose it is is in the bytes too. What is saved isn't work again because its extension has gone.
      if (s.version !== version || (s.extension !== extension && store().needsSave(record))) {
        const bytes = of.pack(record);
        const sum = Pack.sumOf(bytes);
        Object.assign(s, { version, extension });
        if (sum !== s.sum) {
          if (s.isStored) s.prev = { key: s.key, sum: s.sum };
          Object.assign(s, { sum, key: `${record.id}/${sum}`, bytes, isStored: false, storing: null });
        }
        // Undone to what is saved: there is nothing to save.
        if (sum === s.savedSum && !record.savedIsEmpty) record.savedVersion = s.version;
      }
      note(record, `${gone ? "-" : ""}${s.sum}`);
      return s;
    }

    // What a draft names must be there before the draft is: also a version that the reader has gone on from since.
    const writing = new Map(); // key -> the promise of its bytes, until they are there; one that failed stays, unless they are written again

    function keep(s) {
      if (s.isStored || s.storing || !hasData) return;
      const { key, bytes } = s;
      const mine = (s.storing = Pack.deflate(bytes)
        .then((small) => sink.saveDraftData(studyUid, key, small))
        .then(
          () => {
            if (writing.get(key) === mine) writing.delete(key);
            if (s.key === key) Object.assign(s, { isStored: true, bytes: null, storing: null });
          },
          (error) => {
            if (s.key === key) s.storing = null; // with the next draft
            throw error;
          },
        ));
      writing.set(key, mine);
      mine.catch(() => {});
    }

    // ---- which there are ----

    const isWork = (r) => r.isOwn && !!r.model && !r.model.readOnly && !r.model.isKeptElsewhere;
    const own = () => (store() ? store().all().filter(isWork) : []);
    const underWay = new Map(); // record -> {sop, user} of the object that it was last built as
    // Deleted before its first object was known to have arrived: that one is to go, also when the study is closed before.
    function claimDeleted() {
      for (const [record, { sop, user }] of underWay) {
        if (!record.isRemoved || store().deleted.has(record) || store().baseOf(record) || user !== me()) continue;
        if (!host.sentSet(user, `${prefix}${record.id}`).some((item) => item.sop === sop)) continue;
        record.from = sop;
        store().deleted.add(record);
      }
    }
    const deleted = () => {
      if (!store()) return [];
      claimDeleted();
      return [...store().deleted].filter(isWork);
    };
    const changed = () => [...own(), ...deleted()].filter((r) => store().needsSave(r));
    // What a record is replaced by, and of which kind that is. Contours need an image: with nothing left of them, and no image left either, it is a SEG that says so.
    function planOf(record, { metadata, user, headerOf = (sop) => DV.findInstanceMetadataInStudy(metadata, null, sop) }) {
      const isEmpty = store().deleted.has(record) || !store().hasPixels(record);
      const base = store().baseOf(record);
      const supersedes = host.withHidden([...(base ? [base] : []), ...(user ? host.sentSet(user, `${prefix}${record.id}`).map((item) => item.sop) : [])]);
      const kind = of.kindOf(record, isEmpty);
      const O = host.objectsApi();
      const isAlone = kind === "rtstruct" && metadata && O && O.isWithoutImages({ empty: isEmpty, model: record.model, headerOf, supersedes });
      return { isEmpty, supersedes, kind: isAlone ? "seg" : kind };
    }
    const kindOf = (r) => planOf(r, { metadata: host.currentMetadata(), user: me() }).kind;
    const reasonOf = (r) => (r.studyUid !== studyUid ? "other_study" : host.can(kindOf(r)) ? "" : of.noSink);
    const byId = (id) => [...own(), ...deleted()].find((r) => r.id === id) || null;
    const signature = () => changed().map((r) => `${r.id}:${r.model.version}:${r.model.extension || ""}`).join();

    function onStore() {
      if (isQuiet || !host.ctx()) return;
      for (const r of own()) if (r.from && !stateOf(r).savedSum && r.savedVersion === r.model.version) stateOf(r).savedSum = versionOf(r).sum;
      const now = signature();
      if (now === seen) return;
      seen = now;
      host.touched();
    }

    function quietly(fn) {
      const was = isQuiet;
      isQuiet = true;
      try {
        fn();
      } finally {
        isQuiet = was;
        seen = signature();
      }
    }

    function takeOut(record) {
      store().removeOwn(record);
      store().deleted.delete(record);
      of.forget(record);
      states.delete(record);
      asSaved.delete(record);
    }

    // ---- from a draft ----

    // null: they are gone, or aren't what they were. It rejects when the store itself fails: that may have them another time.
    async function read(entry) {
      for (const at of [entry, entry.prev].filter(isObj)) {
        const small = await sink.loadDraftData(studyUid, at.key);
        try {
          const bytes = small && (await Pack.inflate(small instanceof Uint8Array ? small : new Uint8Array(small)));
          if (bytes && Pack.sumOf(bytes) === at.sum) return { ...of.unpack(bytes), sum: at.sum, key: at.key };
        } catch (error) {
          if (root.console) root.console.warn(`[save] what was drafted as ${at.key} is damaged:`, error && error.message);
        }
      }
      return null;
    }

    function load(entry) {
      const mine = turn;
      coming.set(entry.id, entry);
      const done = read(entry).then(
        (found) => {
          if (mine !== turn || coming.get(entry.id) !== entry) return;
          coming.delete(entry.id);
          if (found) take(entry, found);
          else {
            ledger.set(entry.id, new Set([...(ledger.get(entry.id) || []), tokenOf(entry)]));
            host.say(of.damaged());
          }
        },
        (error) => {
          if (mine !== turn) return;
          coming.delete(entry.id); // it stays in the stored draft
          if (root.console) root.console.warn(`[save] a part of the draft (${of.name}) could not be read:`, error);
          host.say(of.unread());
        },
      ).finally(() => mine === turn && host.notify());
      loads.push(done);
      done.finally(() => (loads = loads.filter((l) => l !== done)));
    }

    function take(entry, { sum, key, ...found }) {
      quietly(() => {
        const old = byId(entry.id);
        const isOut = !!old && !old.visible;
        if (old) takeOut(old);
        const record = of.recordOf(found.studyUid, found, entry);
        const { model } = record;
        Object.assign(record, { visible: !isOut, from: entry.base || "", savedIsEmpty: !!entry.empty, past: Array.isArray(entry.past) ? entry.past : [] });
        const s = stateOf(record);
        Object.assign(s, { version: model.version, extension: model.extension || null, sum, key, isStored: true });
        for (const token of [...(Array.isArray(entry.was) ? entry.was : []), `${entry.gone ? "-" : ""}${sum}`]) note(record, String(token));
        listed.add(key);
        if (entry.saved && sum === entry.sum) {
          Object.assign(record, { savedAs: entry.saved, savedVersion: model.version });
          s.savedSum = sum;
          asSaved.add(record);
        }
        if (entry.gone) store().deleted.add(record);
        else store().addOwn(record);
        for (const item of host.sentSet(me(), `${prefix}${record.id}`)) part.sent(item);
        store().changed([{ ...of.refOf(record.id), what: "added", by: "code" }]);
      });
    }

    // Another window's version of what is here, where that one was made from this one and nothing was changed here since.
    function takeLater(entry) {
      const record = byId(entry.id);
      if (!record) return "";
      const s = stateOf(record);
      const token = last(s.tokens);
      if (!token || s.version !== record.model.version || token === tokenOf(entry)) return "";
      if (!(Array.isArray(entry.was) && entry.was.includes(token)) || s.tokens.includes(tokenOf(entry))) return "";
      if (coming.has(entry.id)) return "";
      load(entry);
      return entry.gone ? "deleted" : "changed";
    }

    // ---- the study ----

    // What the study has of the reader's own: a version that is here is saved, or was, whoever saved it.
    function compare(metadata) {
      const O = host.objectsApi();
      const user = me();
      const all = metadata && user ? O.ownObjects(metadata, user, prefix) : [];
      const replaced = metadata && user ? host.replacedIn(metadata, user) : new Map();
      const inForce = all.filter((o) => !replaced.has(o.sop));
      const has = new Set(all.map((o) => o.sop));
      for (const o of inForce) {
        const record = byId(o.set.slice(prefix.length));
        if (record && record.savedAs !== o.sop) known(record, o.sop, o.marker);
      }
      for (const record of [...own(), ...deleted()]) {
        const sop = record.savedAs;
        if (!sop || store().needsSave(record)) continue;
        if (replaced.has(sop)) takeOut(record); // a later one is in the study
        else if (asSaved.has(record)) {
          // The study has it: the draft's copy goes, unless the reader is at it.
          if (has.has(sop)) {
            asSaved.delete(record);
            if (!of.isBusy(record)) takeOut(record);
          }
          else if (!host.sentSet(user, `${prefix}${record.id}`).some((item) => item.sop === sop)) {
            record.savedVersion = null; // it never got there
            asSaved.delete(record);
          }
        }
      }
      store().setMine(new Map(inForce.filter((o) => !o.marker.empty).map((o) => [o.sop, o.set.slice(prefix.length)])));
      store().refresh(studyUid);
    }

    // The object `sop` was made from a version that this record is, or was made from.
    function known(record, sop, { sum, supersedes = [] }) {
      const s = stateOf(record);
      if (!sum || !s.tokens.includes(sum)) return;
      const base = store().baseOf(record);
      if (base && !supersedes.includes(base)) return;
      const isSame = last(s.tokens) === sum && s.version === record.model.version;
      const isEmpty = /^-/.test(sum) || !store().hasPixels(record);
      store().setSaved(record, sop, { version: isSame ? record.model.version : null, isEmpty: isSame && isEmpty });
      if (isSame) s.savedSum = s.sum;
    }

    const part = {
      name: of.name,
      dirty() {
        if (!store()) return { savable: 0, unsavable: 0 };
        const all = changed();
        const savable = all.filter((r) => !reasonOf(r)).length;
        return { savable, unsavable: all.length - savable + coming.size };
      },
      skipped() {
        return [...changed().map((r) => ({ id: r.id, reason: reasonOf(r) })).filter((s) => s.reason), ...[...coming.keys()].map((id) => ({ id, reason: "still_loading" }))];
      },
      build(c) {
        const O = host.objectsApi();
        const headers = new Map();
        const headerOf = (sop) => {
          if (!headers.has(sop)) headers.set(sop, DV.findInstanceMetadataInStudy(c.metadata, null, sop) || null);
          return headers.get(sop);
        };
        const objects = [];
        const skipped = [];
        const kept = {};
        const made = new Map(); // sop -> {record, version, sum, isEmpty}
        const series = {}; // by kind
        for (const record of changed()) {
          if (record.studyUid !== studyUid) {
            skipped.push({ id: record.id, reason: "other_study" });
            continue;
          }
          const isGone = store().deleted.has(record);
          const { sum } = versionOf(record, { gone: isGone });
          const token = `${isGone ? "-" : ""}${sum}`;
          try {
            const { isEmpty, supersedes, kind } = planOf(record, { metadata: c.metadata, user: c.user, headerOf });
            if (c.can && !c.can(kind)) {
              skipped.push({ id: record.id, reason: of.noSink });
              continue;
            }
            const built = O[of.builderOf(kind)]({
              facts: c.facts, metadata: c.metadata, model: record.model, title: record.title, headerOf, by: c.by, user: c.user, now: c.now, empty: isEmpty, sum: token,
              supersedes, number: objects.length, copyOf: record.copyOf || null,
              ...(series[kind] ? { seriesInstanceUid: series[kind] } : {}),
            });
            series[kind] = built.seriesInstanceUid;
            objects.push(built);
            kept[built.sopInstanceUid] = { sum: token };
            made.set(built.sopInstanceUid, { record, version: record.model.version, sum, isEmpty });
            underWay.set(record, { sop: built.sopInstanceUid, user: c.user });
          } catch (error) {
            if (!error.code) throw error;
            skipped.push({ id: record.id, reason: error.code });
          }
        }
        return {
          objects, skipped, kept,
          onStored({ stored }) {
            quietly(() => {
              for (const sop of stored) {
                const { record, version, sum, isEmpty } = made.get(sop) || {};
                if (!record) continue;
                underWay.delete(record);
                store().setSaved(record, sop, { version, isEmpty });
                stateOf(record).savedSum = sum;
                // Deleted while it was being saved for the first time: its object is there now, and is still to go.
                if (record.isRemoved && c.user === me()) store().deleted.add(record);
              }
              store().refresh(studyUid);
            });
          },
        };
      },
      // An object of an earlier session that is on its way.
      sent(item) {
        const set = String((item.marker && item.marker.set) || "");
        const record = set.startsWith(prefix) ? byId(set.slice(prefix.length)) : null;
        if (record && record.savedAs !== item.sop && item.kept) known(record, item.sop, { sum: item.kept.sum, supersedes: item.supersedes });
      },
      hydrate(metadata) {
        if (store()) quietly(() => compare(metadata));
      },
      // What was here and is saved, or was deleted before it ever was: a draft's version of it is done with.
      settled() {
        const open = new Set(changed().map((r) => r.id));
        return [...ledger].filter(([id]) => !open.has(id) && !coming.has(id)).map(([id, sums]) => ({ id, sums: [...sums] }));
      },
      meet(given) {
        const said = { changed: 0, deleted: 0, reload: false };
        for (const entry of listOf(given)) {
          listed.add(entry.key);
          const what = takeLater(entry);
          if (what) said[what] += 1;
        }
        return said;
      },
      draft() {
        const list = [...coming.values()];
        if (!store()) return { list };
        const { downloaded } = host.ctx() || {};
        for (const record of [...own(), ...deleted()]) {
          if (coming.has(record.id)) continue;
          const isGone = store().deleted.has(record);
          const isOpen = store().needsSave(record);
          const waits = () => !!record.savedAs && host.sentSet(me(), `${prefix}${record.id}`).length > 0;
          if (!isOpen && !(record.savedAs && downloaded) && !waits()) continue;
          const s = versionOf(record, { gone: isGone });
          keep(s);
          const base = isOpen ? store().baseOf(record) : record.from;
          list.push({
            id: record.id, key: s.key, sum: s.sum, was: s.tokens.slice(0, -1).slice(-MAX_WAS),
            ...(base ? { base } : {}), ...(isGone ? { gone: true } : {}), ...(isOpen ? {} : { saved: record.savedAs }), ...(record.savedIsEmpty ? { empty: true } : {}), ...(record.past && record.past.length ? { past: record.past } : {}),
            ...(!s.isStored && s.prev ? { prev: s.prev } : {}),
          });
        }
        return { list };
      },
      restore(d) {
        if (!store() || !hasData) return;
        for (const entry of listOf(d)) {
          listed.add(entry.key);
          if (byId(entry.id)) takeLater(entry);
          else if (!coming.has(entry.id) && !(ledger.get(entry.id) || new Set()).has(tokenOf(entry))) load(entry);
        }
      },
      async flush(d) {
        const list = listOf(d);
        const left = [];
        let error = list.length && !hasData ? Object.assign(new Error("the sink keeps no segments"), { code: "DV_DRAFT_SEGMENTS" }) : null;
        for (const entry of error ? [] : list) {
          listed.add(entry.key);
          for (const s of states.values()) if (s.key === entry.key) keep(s); // once more, where that failed
          try {
            await writing.get(entry.key);
            const { prev, ...rest } = entry; // eslint-disable-line no-unused-vars
            left.push(rest);
          } catch (e) {
            error = e;
            // The last version that is there is better than none.
            if (entry.prev) left.push({ ...entry, ...entry.prev, prev: undefined, saved: undefined });
          }
        }
        return { draft: { ...d, list: left }, error };
      },
      written(entries) {
        const text = JSON.stringify(entries);
        for (const s of states.values()) if (s.isStored && text.includes(s.key)) s.prev = null;
        const now = new Set([...states.values()].flatMap((s) => [s.key, s.prev && s.prev.key]));
        for (const s of states.values()) if (s.key && text.includes(s.key)) listed.add(s.key);
        for (const key of [...listed]) {
          if (text.includes(key) || now.has(key)) continue;
          listed.delete(key);
          sink.saveDraftData(studyUid, key, null).catch(() => {});
        }
      },
      async loaded() {
        while (loads.length) await Promise.all(loads);
      },
      onHeld(hold) {
        of.hold(hold ? hold.name : "");
      },
      // The user became known, or is another one: what the one before made is in their own draft.
      onUser(key, previous) {
        if (!store()) return;
        quietly(() => {
          if (previous) {
            turn += 1;
            coming.clear();
            underWay.clear();
            for (const record of [...own(), ...deleted()]) takeOut(record);
            ledger.clear();
          }
          const metadata = host.currentMetadata();
          if (metadata) compare(metadata);
        });
      },
      close() {
        turn += 1;
        off();
      },
    };
    const off = store() ? store().on(onStore) : () => {};
    return part;
  }

  return { create };
});
