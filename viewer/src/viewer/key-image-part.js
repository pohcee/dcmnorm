/**
 * The save controller's part for the key images (study-save.js, "part"): one KOS per save.
 *
 * Dirty: the key images that can be written (those the study has) or the title differ from the user's newest stored KOS
 * (or from what this session stored last, until the study's metadata shows it), or several are in force, which the next
 * save makes one. An empty set over an earlier own KOS is a change too: a tombstone replaces it. Only the user's own
 * KOS is ever read or superseded.
 *
 * Each key image, and the title, has a history (record-versions.js). A key image that one copy of the list lacks is not
 * deleted by that: a deletion is a note of its own.
 *
 * Global `DVKeyImagePart` (classic script, after record-versions.js and draft-merge.js, before study-save.js;
 * module.exports in node):
 *   create(host) -> the part. host: what study-save.js gives its parts (`host` there)
 */
(function (root, factory) {
  const api =
    typeof module === "object" && module.exports
      ? factory(require("./record-versions.js"), require("./draft-merge.js"))
      : factory(root.DVRecordVersions, root.DVDraftMerge);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVKeyImagePart = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (Versions, DraftMerge) {
  "use strict";

  const { KEY } = DraftMerge;
  const KOS_CLASS = "1.2.840.10008.5.1.4.1.1.88.59";
  const DEFAULT_KOS_TITLE = "113000";
  const TITLE = "title";
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const { relation } = Versions;
  const same = (a, b) => a.size === b.size && [...a].every((k) => b.has(k));
  const keysOf = (groups) =>
    new Set(groups.flatMap((g) => (g.frames.length ? g.frames.map((f) => `${g.sop}:${f}`) : [`${g.sop}:0`])));

  function create(host) {
    const KI = () => host.keyImagesApi();
    const me = () => host.ctx().me;
    let stored = null; // what this session stored last: {sop, savedAt, keys: Set, title, empty, supersedes}
    const session = new Map(); // sop -> every one of those
    // The study's own key images were read (or a draft stands for them): an empty list then means "cleared".
    let loaded = false;
    // The title code that counts: one the Key images menu offers, else the default (a stored title outside it reads as
    // the default on both sides, so it is no change).
    const titleOf = (t) => {
      const n = t && KI().noteTitle(t.value);
      return n ? n.value : DEFAULT_KOS_TITLE;
    };
    const hist = new Map(); // key -> its history
    let titleHist = [];
    const ledger = Versions.createLedger();
    const since = new Map(); // a saved key image's note -> when it was first made (ms)
    let again = new Set(); // the keys that the user had deleted and another save has
    // The list and the title as they were when last looked at: what is other since is the user's change.
    let settled = { keys: new Set(), title: DEFAULT_KOS_TITLE };
    const look = () => ({ keys: new Set(KI().items().map(host.keyOf)), title: titleOf(KI().title()) });
    const historyOf = (k) => hist.get(k) || [KEY];
    const versionOf = (k) => ({ root: k, h: historyOf(k) });

    function note() {
      const now = look();
      for (const k of now.keys) {
        if (settled.keys.has(k)) continue;
        // Made again when it had been deleted: later than that.
        hist.set(
          k,
          Versions.extend(
            deletions(k).reduce((all, d) => Versions.join(d, all), []),
            KEY,
          ),
        );
        ledger.withdraw([versionOf(k)]);
      }
      for (const k of settled.keys) {
        if (now.keys.has(k)) continue;
        let h = historyOf(k);
        // Shown again after it had been deleted: this deletion is another one.
        if (again.delete(k))
          h = Versions.extend(
            deletions(k).reduce((all, d) => Versions.join(d, all), h),
            KEY,
          );
        ledger.remove(k, h, Date.now());
        hist.delete(k);
      }
      if (now.title !== settled.title)
        titleHist = Versions.extend(titleHist.length ? titleHist : [settled.title], now.title);
      settled = now;
    }
    const deletions = (k) => [
      ...lineage(host.currentMetadata())
        .gone.filter((g) => g.root === k)
        .map((g) => g.h),
      ...ledger.deletions(k),
    ];
    // The list was brought in step with something: no change of the user's.
    function settle() {
      settled = look();
      for (const k of [...hist.keys()]) if (!settled.keys.has(k)) hist.delete(k);
    }
    // The KOS that the list was in step with or that the reader was told of: the next save replaces them.
    const known = new Set();

    // The newest own KOS this list was last in step with (its sop, and what it said), so that a KOS that turns up
    // later, saved from another tab, is told from the user clearing the list. A restored draft names the KOS it was
    // made against; the draft's list is the user's work, never "in step".
    let knownSop = null;
    let priorBase = null;
    let draftPending = false;
    // What a draft had only as it was sent (listSig): until it is touched, the study's newer one counts.
    let asSent = null;
    const listSig = () => JSON.stringify([KI().items().map(host.keyOf), titleOf(KI().title())]);
    const live = (metadata, user) => (stored && !host.replacedIn(metadata, user).has(stored.sop) ? stored : null);

    // What each own KOS says, replaced ones and tombstones too.
    const read = new WeakMap(); // instance -> {keys, title}
    function saysOf(metadata, o) {
      if (!read.has(o.instance)) {
        const found = o.marker.empty
          ? null
          : KI().fromMetadata(metadata, o.marker.user.toLowerCase(), { latestOwn: () => [o] });
        read.set(o.instance, {
          keys: found ? found.items.map(KI().refKey) : [],
          title: found ? titleOf(found.title) : null,
        });
      }
      return read.get(o.instance);
    }
    function lineage(metadata, notes = ledger.notes()) {
      const objects = [];
      const add = (sop, supersedes, keys, title) =>
        objects.push({
          sop,
          supersedes,
          versions: [
            ...[...keys].map((k) => ({ root: k, token: KEY })),
            ...(title ? [{ root: TITLE, token: title }] : []),
          ],
        });
      for (const o of metadata && me() ? host.objectsApi().ownObjects(metadata, me(), "kos") : []) {
        const { keys, title } = saysOf(metadata, o);
        add(o.sop, Array.isArray(o.marker.supersedes) ? o.marker.supersedes : [], keys, title);
      }
      for (const o of session.values())
        if (!objects.some((x) => x.sop === o.sop)) add(o.sop, o.supersedes, o.keys, o.empty ? null : o.title);
      return Versions.lineage(objects, notes);
    }

    // The user's newest KOS in force as the baseline: the study's, or what this session stored last. That one cleared
    // the list, and the study has another that it didn't name: that one counts.
    const own = (metadata, user) => host.inForce(metadata, user, "kos", stored);
    function baseline(metadata, user) {
      const newest = host.newestOf(own(metadata, user));
      const found = newest ? KI().fromMetadata(metadata, user, { latestOwn: () => [newest] }) : null;
      const fromStudy = found
        ? {
            sop: found.kosSop,
            savedAt: host.savedAtOf(newest),
            keys: new Set(found.items.map(KI().refKey)),
            title: titleOf(found.title),
            found,
          }
        : null;
      const here = live(metadata, user);
      if (here && (!fromStudy || fromStudy.sop === here.sop || (!here.empty && here.savedAt > fromStudy.savedAt)))
        return here;
      return fromStudy;
    }

    const resolve = (metadata, items) =>
      host.objectsApi().resolveKosReferences(metadata, items, { studyUid: host.ctx().studyUid });

    function isDirty(metadata, user) {
      const items = KI().items();
      if (!metadata || (!loaded && !items.length)) return items.length > 0;
      const keys = keysOf(resolve(metadata, items).groups);
      const base = baseline(metadata, user);
      if (!keys.size) return !!base && !base.empty;
      if (base && host.mustBuildAgain(base.sop)) return true;
      if (!base || base.empty || !same(keys, base.keys) || titleOf(KI().title()) !== base.title) return true;
      return part.several().n > 1 || tombstonesOver(metadata).length > 0;
    }
    // The tombstones in force of which something is shown, or was made, again.
    const tombstonesOver = (metadata) => {
      const { inForce, gone } = lineage(metadata);
      const back = gone.some((g) => settled.keys.has(g.root) && relation(historyOf(g.root), g.h) === "after");
      if (!back && ![...again].some((k) => settled.keys.has(k))) return [];
      const empty = host
        .objectsApi()
        .ownObjects(metadata, me(), "kos")
        .filter((o) => o.marker.empty)
        .map((o) => o.sop);
      return [...empty, ...[...session.values()].filter((o) => o.empty).map((o) => o.sop)].filter((sop) =>
        inForce.includes(sop),
      );
    };

    const listMatches = (base) => {
      const keys = keysOf(resolve(host.currentMetadata() || {}, KI().items()).groups);
      return base ? !base.empty && same(keys, base.keys) && titleOf(KI().title()) === base.title : !keys.size;
    };
    const tick = (base) =>
      KI().setStored(
        Object.fromEntries(
          [...settled.keys].filter((k) => base && !base.empty && base.keys.has(k)).map((k) => [k, base.sop]),
        ),
      );

    // Brings the list in step with the user's newest own KOS when that is one it did not know (the first read, a name
    // given late, or another tab's save; drafts are per study and shared by every tab). An unchanged list is replaced
    // by it; a list with changes of its own, or a draft's, gets its key images added, but for those that the user has
    // deleted, and loses what is known to have been deleted since: so saving never supersedes or tombstones a KOS the
    // list didn't know.
    function sync(metadata) {
      const user = me();
      if (!metadata || !user) return;
      note();
      const list = own(metadata, user);
      const base = baseline(metadata, user);
      const baseSop = base ? base.sop : null;
      const here = live(metadata, user);
      // Still in force, and the list has been in step with the other one too.
      const passed =
        known.has(baseSop) && !!knownSop && (list.some((o) => o.sop === knownSop) || (!!here && here.sop === knownSop));
      const news = draftPending || (baseSop !== knownSop && !passed);
      for (const o of list) known.add(o.sop);
      const now = lineage(metadata);
      if (!news) {
        shownAgain(base, now);
        tick(base);
        ledger.settle(now.heads, now.gone);
        return;
      }
      const clean = asSent !== null ? asSent === listSig() : !draftPending && listMatches(priorBase);
      draftPending = false;
      asSent = null;
      const found = base && base.found;
      // On its way, and the newer list doesn't know it: both.
      const beside =
        !!found && host.sentSet(user, "kos").some((item) => item.sop !== baseSop && now.inForce.includes(item.sop));
      const items = KI().items();
      const title = now.heads.find((v) => v.root === TITLE && base && !base.empty && v.token === base.title);
      const follows = clean && !beside;
      const over = (k) =>
        [...now.gone, ...ledger.deletions(k).map((h) => ({ root: k, h }))].some(
          (d) => d.root === k && relation(d.h, historyOf(k)) === "after",
        );
      const stays = follows && (found || !base || base.empty) ? [] : items.filter((r) => !over(host.keyOf(r)));
      const shown = new Map(items.map((r) => [host.keyOf(r), r]));
      const comes = (found ? found.items : []).filter((r) => {
        const k = KI().refKey(r);
        const v = now.heads.find((x) => x.root === k);
        return !ledger.hides({ root: k, h: v ? v.h : [KEY] });
      });
      const have = new Set(comes.map(KI().refKey));
      KI().setItems([
        ...comes.map((r) => shown.get(KI().refKey(r)) || r),
        ...stays.filter((r) => !have.has(host.keyOf(r))),
      ]);
      if (title && (follows || !titleHist.length || relation(title.h, titleHist) === "after")) {
        if (found && found.title) KI().setTitle(found.title);
        titleHist = title.h;
      }
      settle();
      for (const v of now.heads)
        if (settled.keys.has(v.root)) hist.set(v.root, hist.has(v.root) ? Versions.join(hist.get(v.root), v.h) : v.h);
      shownAgain(base, now);
      tick(base);
      ledger.settle(now.heads, now.gone);
      if (!clean || beside) host.scheduleDraft();
      knownSop = baseSop;
      priorBase = base && !base.empty ? base : null;
    }
    function shownAgain(base, { heads, gone }) {
      const was = again;
      again = new Set(
        heads
          .filter(
            (v) =>
              v.again &&
              settled.keys.has(v.root) &&
              base &&
              !base.empty &&
              base.keys.has(v.root) &&
              (was.has(v.root) ||
                Versions.deletionsOf(v, gone, ledger.notes()).some((d) => relation(historyOf(v.root), d) !== "after")),
          )
          .map((v) => v.root),
      );
      if (typeof KI().setAgain === "function" && (was.size || again.size)) KI().setAgain([...again]);
    }

    const part = {
      name: "keyImages",
      dirty() {
        const metadata = host.currentMetadata();
        // The references that can't be written are reported, so the badge is never silently 0 for them.
        const unsavable = metadata ? resolve(metadata, KI().items()).skipped.length : 0;
        return { savable: isDirty(metadata, me()) ? 1 : 0, unsavable };
      },
      skipped() {
        const metadata = host.currentMetadata();
        return metadata ? resolve(metadata, KI().items()).skipped : [];
      },
      build(c) {
        const O = host.objectsApi();
        const items = KI().items();
        // Over the limit (a merge kept every item): refused until the list is at most the limit, nothing dropped.
        const over = host.kiOverText(items.length);
        if (over) throw new Error(over);
        const { groups, skipped } = resolve(c.metadata, items);
        // Every one in force that the reader has seen or was told of.
        const before = own(c.metadata, c.user).filter((o) => known.has(o.sop));
        // This session's last KOS is superseded too, whether or not the study's metadata lists it (a host source
        // without addObjects): else each save would leave another current KOS.
        const last = stored && stored.sop ? stored : null;
        const supersedes = host.withHidden([
          ...before.map((o) => o.sop),
          ...tombstonesOver(c.metadata),
          ...(last ? [last.sop] : []),
          ...host.sentSet(c.user, "kos").map((item) => item.sop),
        ]);
        const title = KI().title();
        const common = { facts: c.facts, metadata: c.metadata, title, by: c.by, user: c.user, supersedes, now: c.now };
        const unlisted = last && !last.empty && last.series && !before.some((o) => o.sop === last.sop);
        const tombstoned = [
          ...before.map((o) => ({ sop: o.sop, sopClass: KOS_CLASS })),
          ...(unlisted ? [{ sop: last.sop, sopClass: KOS_CLASS, series: last.series }] : []),
        ];
        let built = null;
        if (groups.length) built = O.buildKos({ ...common, references: items });
        else if (tombstoned.length) built = O.buildKos({ ...common, references: [], extraSeries: tombstoned });
        if (!built) return { objects: [], skipped };
        const inKos = new Set(groups.map((g) => g.sop));
        const keys = keysOf(groups);
        const tickKeys = items.filter((r) => inKos.has(r.sop)).map(KI().refKey);
        return {
          objects: [built],
          skipped,
          kept: { [built.sopInstanceUid]: { keys: [...keys], title: titleOf(title) } },
          onStored(result) {
            if (!result.stored.includes(built.sopInstanceUid)) return;
            note();
            const shownTwice = new Set([...again].filter((k) => keys.has(k)));
            for (const k of shownTwice)
              hist.set(
                k,
                Versions.extend(
                  deletions(k).reduce((all, d) => Versions.join(d, all), historyOf(k)),
                  KEY,
                ),
              );
            knownSop = built.sopInstanceUid;
            stored = {
              sop: built.sopInstanceUid,
              series: built.seriesInstanceUid,
              savedAt: c.now.toISOString(),
              keys,
              title: titleOf(title),
              empty: !groups.length,
              supersedes,
            };
            session.set(stored.sop, stored);
            priorBase = stored.empty ? null : stored;
            const now = lineage(host.currentMetadata());
            ledger.settle(now.heads, now.gone);
            again = new Set([...again].filter((k) => !shownTwice.has(k)));
            if (shownTwice.size && typeof KI().setAgain === "function") KI().setAgain([...again]);
            KI().setStored(Object.fromEntries(tickKeys.map((k) => [k, built.sopInstanceUid])));
          },
        };
      },
      // As measurements: the KOS of an earlier session that is on its way is the last one stored.
      sent(item) {
        if (!item.kept || !Array.isArray(item.kept.keys)) return;
        const one = {
          sop: item.sop,
          series: item.series,
          savedAt: host.savedAtOf(item),
          keys: new Set(item.kept.keys),
          title: item.kept.title,
          empty: !!item.marker.empty,
          supersedes: item.supersedes,
        };
        session.set(item.sop, one);
        if (!host.laterSent(stored, item)) return;
        stored = { ...one, supersedes: [...new Set([...item.supersedes, ...((stored && stored.supersedes) || [])])] };
        // The draft may have been written before the sink had answered.
        if (knownSop === null || item.supersedes.includes(knownSop)) knownSop = item.sop;
      },
      // What isn't there to be seen, for the draft's `gone` (record-versions.js notes): deletions, and those taken
      // back.
      gone() {
        note();
        const metadata = host.currentMetadata();
        const { heads, gone, there } = lineage(metadata, null);
        const inAny = (k) => [...heads, ...gone].some((v) => v.root === k);
        const out = {};
        for (const [k, list] of Object.entries(ledger.own())) {
          const left = list.filter((n) =>
            n.saved
              ? ledger.hadDraft(k, KEY) && !gone.some((g) => g.root === k && Versions.knows(g.h, n.h))
              : ledger.hadDraft(k, KEY) || inAny(k),
          );
          if (left.length) out[k] = left;
        }
        for (const k of settled.keys) {
          const h = historyOf(k);
          const head = there.find((v) => v.root === k);
          if (
            !head ||
            !ledger.hadDraft(k, `-${KEY}`) ||
            Versions.count(h, `-${KEY}`) <= Versions.count(head.h, `-${KEY}`)
          )
            continue;
          const id = `${k}\n${h.length}`;
          if (!since.has(id)) since.set(id, Date.now());
          out[k] = [...(out[k] || []), { h, at: since.get(id), saved: true }];
        }
        const left = Versions.fresh(out, Date.now());
        for (const [k, list] of Object.entries(left))
          for (const n of list) if (Versions.isDeletion(n.h)) ledger.inDraft(k, `-${KEY}`);
        return left;
      },
      // What is as it is in the study, or deleted there: what a draft has of it is done with.
      settled() {
        note();
        const metadata = host.currentMetadata();
        const { gone } = lineage(metadata);
        const base = baseline(metadata, me());
        if (!base || base.empty) return gone;
        const keys = [...settled.keys].filter((k) => base.keys.has(k)).map(versionOf);
        const title =
          titleOf(KI().title()) === base.title ? [{ root: TITLE, h: titleHist.length ? titleHist : [base.title] }] : [];
        return [...keys, ...title, ...gone];
      },
      // How many are in force: {n, sops}. Only the newest is shown.
      several() {
        const metadata = host.currentMetadata();
        const here = live(metadata, me());
        const sops = own(metadata, me()).map((o) => o.sop);
        if (here && !here.empty && !sops.includes(here.sop)) sops.push(here.sop);
        return { n: sops.length, sops };
      },
      again: () => [...again],
      // As for measurements: key images of a draft that another window has deleted, and those whose deletion was taken
      // back there.
      meet(given, said) {
        note();
        const d = isObj(given) ? given : {};
        ledger.hear(said);
        const theirs = (Array.isArray(d.items) ? d.items : []).map((r) => ({
          root: host.keyOf(r),
          h: DraftMerge.keyHistory(d, host.keyOf(r)),
        }));
        const back = ledger.withdraw([...theirs, ...ledger.heardVersions()]);
        const base = baseline(host.currentMetadata(), me());
        const saved = (k) => !!base && !base.empty && base.keys.has(k);
        for (const v of [...theirs.filter((t) => !saved(t.root)), ...ledger.heardVersions()]) {
          if (hist.has(v.root)) hist.set(v.root, Versions.join(hist.get(v.root), v.h));
        }
        const dropped = new Set([...settled.keys].filter((k) => !saved(k) && ledger.laterNote(versionOf(k))));
        if (dropped.size) {
          KI().setItems(
            KI()
              .items()
              .filter((r) => !dropped.has(host.keyOf(r))),
          );
          settle();
        }
        if (back) {
          draftPending = true;
          sync(host.currentMetadata());
        }
        return { changed: 0, deleted: dropped.size, reload: false };
      },
      draft() {
        const base = baseline(host.currentMetadata(), me());
        note();
        for (const k of settled.keys) if (!(base && !base.empty && base.keys.has(k))) ledger.inDraft(k, KEY);
        return {
          items: KI().items(),
          title: KI().title(),
          base: base ? base.sop : null,
          hist: {
            ...Object.fromEntries([...settled.keys].map((k) => [k, historyOf(k)])),
            [TITLE]: titleHist.length ? titleHist : [settled.title],
          },
        };
      },
      restore(d, { clean = false, gone: said } = {}) {
        if (!isObj(d)) return;
        loaded = true;
        note(); // what the user deleted in this session stays so
        knownSop = typeof d.base === "string" ? d.base : null;
        draftPending = true;
        KI().setItems(Array.isArray(d.items) ? d.items : []);
        if (isObj(d.title)) KI().setTitle(d.title);
        asSent = clean ? listSig() : null;
        settle();
        for (const k of settled.keys) {
          hist.set(k, DraftMerge.keyHistory(d, k));
          ledger.inDraft(k, ...historyOf(k));
        }
        titleHist = DraftMerge.titleHistory(d);
        part.restoreGone(said);
      },
      restoreGone(said) {
        loaded = true;
        if (Object.keys(said || {}).length) draftPending = true;
        ledger.open(said);
        ledger.withdraw([...settled.keys].map(versionOf));
      },
      // The study's metadata is (re)loaded: the stored KOS is the user's key images, unless they have changes of their
      // own.
      hydrate(metadata) {
        if (!metadata) return;
        loaded = true;
        sync(metadata);
        if (!KI().title()) KI().setTitle({ value: DEFAULT_KOS_TITLE });
      },
      // Held for another user (see becomeUser): the panel says whose they are and offers Discard held work.
      onHeld(hold) {
        if (KI() && typeof KI().setHeld === "function") {
          KI().setHeld(hold ? { name: hold.name, discard: () => host.discardHeld(["keyImages"]) } : null);
        }
      },
      // The user became known (or changed). Their own stored key images join the list, never another user's.
      onUser(key, previous) {
        const metadata = host.currentMetadata();
        if (previous) {
          // The previous user's list (kept in their own draft entry) leaves: the new user's stored one comes in.
          stored = null;
          knownSop = null;
          priorBase = null;
          for (const kept of [hist, known, session, since, again]) kept.clear();
          ledger.clear();
          titleHist = [];
          KI().setItems([]);
          KI().setStored({});
          settle();
          draftPending = false;
          asSent = null;
          if (!metadata) return;
          sync(metadata);
          return;
        }
        if (!metadata) return; // hydrate() reads them once the study is loaded
        sync(metadata);
        if (!KI().title()) KI().setTitle({ value: DEFAULT_KOS_TITLE });
      },
    };
    return part;
  }

  return { create };
});
