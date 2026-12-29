/**
 * The save controller's part for the measurements (study-save.js, "part"): one GSPS set per image series, one slide SR
 * (src/core/objects/slide-sr.js, marker set "slide:<series>") per slide series, and beside them the measurement report
 * (measurement-report-part.js).
 *
 * Every record of the user's has a history here (record-versions.js): what it was made from. What is shown is decided
 * by it alone:
 *   - a stored version is shown unless one on the page was made from it, or the user has deleted it and not saved that
 *     yet;
 *   - a saved record whose object was replaced follows the study; an unsaved one stays, unless it is known to have been
 *     replaced;
 *   - a save replaces an object only when each measurement in it is accounted for: it is on the page, or a later
 *     version of it is, or the user has deleted it. What was never shown is never replaced.
 * Deletions, and saved versions whose history the study can't tell (a state of it was in a draft only), are notes: they
 * are in the draft's `gone`.
 *
 * Global `DVMeasurementPart` (classic script, after record-versions.js, before study-save.js; module.exports in node):
 *   create(host) -> the part. host: what study-save.js gives its parts (`host` there)
 */
(function (root, factory) {
  const api =
    typeof module === "object" && module.exports
      ? factory(require("./record-versions.js"), require("./measurement-report-part.js"))
      : factory(root.DVRecordVersions, root.DVMeasurementReportPart);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVMeasurementPart = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (Versions, ReportPart) {
  "use strict";

  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const { rootOf, lastOf, relation, isDeletion } = Versions;
  const saveIdOf = (o) => (o.records && typeof o.records.saveId === "string" && o.records.saveId) || o.sop;

  function create(host) {
    const MS = () => host.measurementSave();
    const me = () => host.ctx().me;
    const hist = new Map(); // record id -> its history
    // Record id -> the history of its saved version, as far as the study or this session's save tells.
    const sure = new Map();
    const seen = new Map(); // record id -> what it said when last looked at
    const times = new Map(); // record id -> when it last changed (ms), for the draft
    const ledger = Versions.createLedger(); // the user's deletions, and what drafts told
    const since = new Map(); // a saved version's note -> when it was first made (ms)
    // What this session stored, per user: Map(sop -> {sop, marker, records}). It counts as stored whether or not the
    // study's metadata lists it (a host source without addObjects never does).
    const session = new Map();
    const sessionOf = (user) => {
      if (!session.has(user)) session.set(user, new Map());
      return session.get(user);
    };
    const carry = new Map(); // user -> Map(image series -> [old SOPs a failed group object left current])
    // The record ids each carried old object holds (old SOP -> ids): a carried object whose records span groups stays
    // spanning on the next save (superseded only once every group holding them is stored), not given to one group.
    const carryIds = new Map(); // user -> Map(old SOP -> [record ids])

    const report = ReportPart.create(host);

    const forget = (id) => {
      for (const map of [hist, sure, seen, times]) map.delete(id);
    };
    // What is known of a saved version: with a deletion that only a draft tells of, it may be one that was made again
    // and isn't saved, where this viewer hasn't read the study since.
    const deletions = (h) => h.filter((token) => token[0] === "-").length;
    function savedOf(r) {
      const id = String(r.id);
      const { root: name, h } = versionOf(r);
      const known = sure.get(id);
      return { root: name, h: known && lastOf(known) === lastOf(h) && deletions(h) > deletions(known) ? known : h };
    }
    const versionOf = (r) => ({ root: rootOf(r.id), h: hist.get(String(r.id)) || [] });
    // The notes, and what the saved versions on the page are known to be made from.
    const allNotes = () => {
      const out = {};
      for (const r of MS().ownRecords()) {
        const h = r.gsps && sure.get(String(r.id));
        if (h && h.length > 1) out[rootOf(r.id)] = [...(out[rootOf(r.id)] || []), { h }];
      }
      return Versions.mergeNotes(ledger.notes(), out);
    };
    const stored = (metadata, user, told = allNotes()) =>
      MS().ownStored(metadata, user, { more: [...sessionOf(user).values()], notes: told });

    // The histories as the page is now: what is other than when last looked at is the user's change.
    function stamp() {
      const now = Date.now();
      for (const [given, record] of MS().takeRemoved()) {
        const id = String(given);
        const name = rootOf(id);
        const h = Versions.extend(hist.get(id) || [], MS().tokenOf(record));
        ledger.remove(name, h, now);
        forget(id);
      }
      for (const r of MS().ownRecords()) {
        const id = String(r.id);
        const token = MS().tokenOf(r);
        if (seen.get(id) === token) continue;
        hist.set(id, hist.has(id) ? Versions.extend(hist.get(id), token) : madeAgain(rootOf(id), token));
        if (seen.has(id) || !r.gsps) times.set(id, now);
        seen.set(id, token);
        ledger.withdraw([versionOf(r)]);
      }
    }
    // A record that is new here: made again when it had been deleted, so later than that.
    const madeAgain = (name, token) =>
      Versions.extend(
        allDeletions(name).reduce((all, d) => Versions.join(d, all), []),
        token,
      );
    function allDeletions(name) {
      const gone = stored(host.currentMetadata(), me()).gone.filter((g) => g.root === name);
      return [...gone.map((g) => g.h), ...ledger.deletions(name)];
    }

    // The page as the study has it now (see above). only: "equal": what is as it is in the study is saved, and nothing
    // else.
    function follow(metadata, { only } = {}) {
      const user = me();
      if (!user) return;
      stamp();
      const { heads, gone, inForce, named } = stored(metadata, user);
      const left = new Set(heads);
      const take = new Map();
      const after = []; // versions on the page when this is done
      const keep = (id, h) => {
        hist.set(id, h);
        after.push({ root: rootOf(id), h });
      };
      const at = (v) => v.sops.find((sop) => !host.mustBuildAgain(sop));
      const rest = [];
      for (const r of MS().ownRecords()) {
        const id = String(r.id);
        const { root: name, h } = versionOf(r);
        const v = heads.find((x) => left.has(x) && x.root === name && x.token === lastOf(h));
        if (!v) {
          rest.push(r);
          continue;
        }
        left.delete(v);
        const sop = v.sops.includes(r.gsps) ? r.gsps : at(v);
        if (sop && r.gsps !== sop) take.set(r.id, { gsps: sop, owner: user });
        keep(id, Versions.join(h, v.h));
        sure.set(
          id,
          r.gsps && sure.has(id) && lastOf(sure.get(id)) === v.token ? Versions.join(sure.get(id), v.h) : v.h,
        );
      }
      if (!only) {
        for (const r of rest) {
          const id = String(r.id);
          const { root: name, h } = versionOf(r);
          const over =
            [...heads, ...gone].some((x) => x.root === name && relation(x.h, h) === "after") ||
            Versions.isOver(ledger.notes(), { root: name, h }) ||
            heads.some((x) => x.root === name && x.token === lastOf(h));
          if (!over && !(r.gsps && (named.has(r.gsps) || inForce.includes(r.gsps)))) {
            after.push({ root: name, h });
            continue;
          }
          const same = [...left].filter((x) => x.root === name);
          const v = same.find((x) => relation(x.h, h) === "after") || same[0];
          if (!v) {
            take.set(r.id, null);
            forget(id);
            continue;
          }
          left.delete(v);
          const { id: _, ...fields } = v.record; // eslint-disable-line no-unused-vars
          take.set(r.id, fields);
          seen.delete(id);
          keep(id, relation(v.h, h) === "after" ? Versions.join(v.h, h) : v.h);
          sure.set(id, v.h);
        }
      }
      MS().replaceOwn(take);
      const add = only
        ? []
        : [...left].filter(
            (v) => !ledger.hides(v) && !after.some((x) => x.root === v.root && relation(x.h, v.h) === "after"),
          );
      const taken = new Set(
        MS()
          .studyRecords()
          .map((r) => String(r.id)),
      );
      for (const v of MS().withIds(add, (id) => taken.has(id))) {
        hist.set(String(v.record.id), v.h);
        sure.set(String(v.record.id), v.h);
      }
      MS().replaceOwn(
        new Map(),
        add.map((v) => v.record),
      );
      for (const r of MS().ownRecords())
        if (take.has(r.id) || !seen.has(String(r.id))) seen.set(String(r.id), MS().tokenOf(r));
      markVersions();
      if (!only) ledger.settle(heads, gone);
      if (!only && (take.size || add.length)) host.scheduleDraft();
    }

    // Two versions of one record that are both on the page say so (measurements.js versionNote).
    function markVersions() {
      const all = MS().ownRecords();
      const n = new Map();
      for (const r of all) n.set(rootOf(r.id), (n.get(rootOf(r.id)) || 0) + 1);
      const marks = all.filter((r) => !r.versionOf && n.get(rootOf(r.id)) > 1 && rootOf(r.id) !== String(r.id));
      MS().replaceOwn(new Map(marks.map((r) => [r.id, { versionOf: rootOf(r.id) }])));
    }

    // What a save has to do: planSeriesSave's plan, and of the objects in force which are replaced.
    function planNow(metadata, user) {
      const O = host.objectsApi();
      stamp();
      const index = MS().sopIndex(metadata);
      const metadataFor = (sop) => index.get(sop) || null;
      const { found, objects, deleted } = accounted(metadata, user);
      const idsOf = carryIds.get(user) || new Map();
      // Old objects a partly failed save did not replace (their group's object failed): superseded by the next save.
      const carried = [...(carry.get(user) || new Map()).entries()]
        .flatMap(([series, sops]) => sops.map((sop) => ({ sop, series, ids: idsOf.get(sop) || [], images: [] })))
        .filter((o) => !objects.has(o.sop));
      const inStudy = MS()
        .storedOwnFrom(
          found.objects.filter((o) => objects.has(o.sop)),
          { metadataFor },
        )
        .map((o) => ({ ...o, ids: objects.get(o.sop).ids, keep: objects.get(o.sop).keep }));
      const storedOwn = [...inStudy, ...carried];
      // A slide's measurements go into a slide SR: none without a sink that takes an SR.
      const skip = (m) => (m && m.space === "slide" && typeof host.can === "function" && !host.can("sr") ? "no_sr_sink" : O.measurementGspsSkip(m));
      const p = MS().planSeriesSave(MS().ownRecords(), storedOwn, { metadataFor, skip });
      // Which records each old object holds: a series split into presentation groups supersedes per group (gsps.js).
      for (const [series, entry] of Object.entries(p.plan)) {
        entry.deleted = [...deleted.values()].flat().filter((d) => d.series === series);
        entry.supersedesIds = {};
        for (const o of storedOwn) {
          if (o.series === series && !o.keep)
            entry.supersedesIds[o.sop] = [...new Set([...(entry.supersedesIds[o.sop] || []), ...o.ids])];
        }
        // All that is on its way for this series, whatever it was made from: a deletion, or an object that the study's
        // newest one doesn't know.
        for (const item of host.sentSet(user, `${entry.slide ? "slide" : "gsps"}:${series}`)) {
          if (
            entry.supersedesSops.includes(item.sop) ||
            found.named.has(item.sop) ||
            (found.inForce.includes(item.sop) && !item.marker.empty)
          )
            continue;
          entry.supersedesSops.push(item.sop);
          entry.supersedesIds[item.sop] = item.ids;
        }
        // What an object on its way replaced, with the records of that one.
        entry.supersedesSops = host.withHidden(entry.supersedesSops, (hidden, by) => {
          entry.supersedesIds[hidden] = entry.supersedesIds[by] || [];
        });
      }
      return { ...p, deleted };
    }

    /**
     * The user's objects in force of which the page accounts for every measurement: {found: the lineage, objects: Map
     * sop -> {ids: the records here that its measurements are, or became, keep: it has something this viewer can't
     * show, so it stays}, deleted: the notes that a save carries out}.
     */
    function accounted(metadata, user) {
      const found = stored(metadata, user);
      const page = MS()
        .ownRecords()
        .map((r) => ({ id: String(r.id), ...versionOf(r) }));
      const deleted = new Map(); // note -> [{series, id, token}]: what a save carries out
      const here = (v, series) => {
        const same = page.filter((p) => p.root === v.root);
        const p = same.find((x) => relation(x.h, v.h) === "same") || same.find((x) => relation(x.h, v.h) === "after");
        if (p) return p.id;
        const note = ledger.deletionOf(v);
        // Deleted in a save already: the save that kept it didn't know.
        if (!note && Versions.deletionsOf(v, found.gone, ledger.notes()).length) return `-${v.root}`;
        if (!note) return null;
        if (!note.saved) deleted.set(note, [...(deleted.get(note) || []), { series, id: v.id, token: v.token }]);
        return `-${v.root}`;
      };
      const objects = new Map();
      for (const o of found.objects) {
        if (!found.inForce.includes(o.sop)) continue;
        const versions = found.there.filter((v) => v.sops[0] === o.sop);
        const ids = versions.map((v) => {
          const id = here(v, o.series);
          if (id !== null) return id;
          const by = found.there
            .filter((w) => w.root === v.root && relation(w.h, v.h) === "after")
            .map((w) => here(w, o.series))
            .find((x) => x !== null);
          return by === undefined ? null : by;
        });
        if (ids.includes(null)) continue;
        const raw = (o.records && Array.isArray(o.records.measurements) ? o.records.measurements : []).length;
        // A deletion, with nothing left of its series: it is replaced when what it deleted was made again.
        const back = () =>
          found.gone.some(
            (g) => g.sops.includes(o.sop) && page.some((p) => p.root === g.root && relation(p.h, g.h) === "after"),
          );
        if (!raw && !back()) continue;
        objects.set(o.sop, { ids, keep: raw > versions.length });
      }
      return { found, objects, deleted };
    }

    // Saved versions of which a draft, or an object in force, has a state that the study doesn't know to be an earlier
    // one: told in the draft. And the user's deletions, where there is something that they are of.
    function notesNow() {
      const metadata = host.currentMetadata();
      const raw = stored(metadata, me(), null);
      const had = (name, token) =>
        ledger.hadDraft(name, token) ||
        raw.objects.some((o) => o.versions.some((v) => v.root === name && v.token === token));
      const told = (list) => list.reduce((all, v) => all.concat(v.h), []);
      const lacks = (name, h, there) =>
        h.some(
          (token) =>
            !there.includes(token) &&
            (ledger.hadDraft(name, token) || raw.there.some((v) => v.root === name && v.token === token)),
        );
      const out = {};
      const say = (name, note) => {
        out[name] = [...(out[name] || []), note];
      };
      for (const [name, list] of Object.entries(ledger.own())) {
        for (const n of list) {
          const of = n.h.filter((token) => token[0] !== "-");
          const worth = n.saved
            ? lacks(name, of, told(raw.gone.filter((g) => g.root === name)))
            : of.some((token) => had(name, token));
          if (worth) say(name, n);
        }
      }
      for (const r of MS().ownRecords()) {
        if (!r.gsps) continue;
        const { root: name, h } = savedOf(r);
        if (!lacks(name, h.slice(0, -1), told(raw.heads.filter((v) => v.root === name && v.token === lastOf(h)))))
          continue;
        const key = `${name}\n${h.join()}`;
        if (!since.has(key)) since.set(key, Date.now());
        say(name, { h, at: since.get(key), saved: true });
      }
      return out;
    }

    const part = {
      name: "measurements",
      dirty() {
        const p = planNow(host.currentMetadata(), me());
        return { savable: p.pending || (report.isDue() ? 1 : 0), unsavable: p.unsavable.length };
      },
      skipped() {
        return planNow(host.currentMetadata(), me()).unsavable;
      },
      build(c) {
        const p = planNow(c.metadata, c.user);
        const built = host
          .objectsApi()
          .planMeasurementGsps({
            facts: c.facts,
            metadata: c.metadata,
            saveId: c.saveId,
            plan: p.plan,
            by: c.by,
            user: c.user,
            now: c.now,
          });
        const tokens = new Map(
          MS()
            .ownRecords()
            .map((r) => [String(r.id), MS().tokenOf(r)]),
        );
        const told = MS().toldIn(p.plan);
        const madeOf = (o) => {
          const marker = host.markerJson(o) || {};
          const records = host.recordsJson(o);
          const ids = (records && Array.isArray(records.measurements) ? records.measurements : [])
            .filter(isObj)
            .map((m) => String(m.id));
          return {
            sop: o.sopInstanceUid,
            series: o.imageSeriesUid,
            ids,
            records,
            marker,
            supersedes: Array.isArray(marker.supersedes) ? marker.supersedes : [],
          };
        };
        const made = built.objects.map(madeOf);
        const has = new Set([
          ...MS().ownRecords().map((r) => rootOf(r.id)),
          ...stored(c.metadata, c.user).objects.flatMap((o) => [...o.versions, ...(o.deleted || [])].map((v) => v.root)),
        ]);
        const reported = report.build(c, (name) => has.has(name));
        // Old objects a deferred group left current (their records' other groups were not all stored): carried.
        const keptBySeries = new Map();
        const later = Array.isArray(built.later) ? built.later : [];
        const deferred = (stored) =>
          later.map((fn) => {
            const { object, kept } = fn(stored);
            made.push(madeOf(object));
            if (kept.length) keptBySeries.set(object.imageSeriesUid, kept);
            return object;
          });
        return {
          objects: reported ? [...built.objects, reported] : built.objects,
          skipped: [...p.unsavable, ...built.skipped],
          // A series' group whose marker supersedes an old object spanning several groups: built once the others were
          // stored (gsps.js planMeasurementGsps `later`), and stored in a second call; for a sink that stores all or
          // nothing (a download), built once the others were encoded, and stored in the same call.
          more: later.length ? deferred : undefined,
          onStored(result) {
            const stored = new Set(result.stored);
            if (reported) report.onStored(c.user, reported, stored.has(reported.sopInstanceUid));
            const seriesStored = new Set(made.filter((m) => stored.has(m.sop)).map((m) => m.series));
            const now = new Map(
              MS()
                .ownRecords()
                .map((r) => [String(r.id), r]),
            );
            const map = {};
            const written = new Map();
            for (const [id, r] of now) map[id] = r.gsps || null;
            for (const m of made) {
              for (const id of m.ids) {
                const r = now.get(id);
                if (!r || MS().tokenOf(r) !== tokens.get(id)) continue; // deleted or edited meanwhile
                if (stored.has(m.sop)) {
                  map[id] = m.sop;
                  if (told.has(id)) written.set(r.id, told.get(id));
                }
                // Failed while another object of its series was stored: that save is the series' newest, so the record
                // is unsaved (kept in the draft); its old object is left current (not superseded) until the next save.
                else if (seriesStored.has(m.series)) map[id] = null;
              }
            }
            MS().applyStored(map, c.user, written);
            for (const id of now.keys())
              if (map[id] && made.some((m) => m.sop === map[id]) && hist.has(id)) sure.set(id, hist.get(id));
            // What this session stored, and the old objects a failed group left current.
            if (!carry.has(c.user)) carry.set(c.user, new Map());
            if (!carryIds.has(c.user)) carryIds.set(c.user, new Map());
            const left = carry.get(c.user);
            const leftIds = carryIds.get(c.user);
            const replaced = new Set();
            for (const m of made) {
              if (!stored.has(m.sop)) continue;
              for (const sop of m.supersedes) replaced.add(sop);
              sessionOf(c.user).set(m.sop, { sop: m.sop, marker: m.marker, records: m.records });
            }
            // A deletion is carried out once an object of its series' save is stored: each of them says it.
            for (const [n, list] of p.deleted) if (list.some((d) => seriesStored.has(d.series))) n.saved = true;
            for (const series of seriesStored) {
              const failed = made.filter((m) => m.series === series && !stored.has(m.sop)).flatMap((m) => m.supersedes);
              const current = [...failed, ...(keptBySeries.get(series) || [])].filter((sop) => !replaced.has(sop));
              const idsBySop = (p.plan[series] && p.plan[series].supersedesIds) || {};
              for (const sop of replaced) leftIds.delete(sop);
              for (const sop of current)
                if (Array.isArray(idsBySop[sop]) && idsBySop[sop].length) leftIds.set(sop, idsBySop[sop].map(String));
              if (current.length) left.set(series, [...new Set(current)]);
              else left.delete(series);
            }
          },
        };
      },
      draft() {
        stamp();
        const gsps = {};
        const changedAt = {};
        const histories = {};
        for (const r of MS().ownRecords()) {
          const id = String(r.id);
          if (r.gsps) gsps[id] = r.gsps;
          else ledger.inDraft(rootOf(id), seen.get(id));
          if (times.has(id)) changedAt[id] = times.get(id);
          histories[id] = r.gsps ? savedOf(r).h : hist.get(id);
        }
        const left = carry.get(me());
        const leftIds = carryIds.get(me());
        return {
          records: MS().workspaceRecords(),
          gsps,
          changedAt,
          hist: histories,
          ...(left && left.size ? { carry: Object.fromEntries(left) } : {}),
          ...(left && left.size && leftIds && leftIds.size ? { carryIds: Object.fromEntries(leftIds) } : {}),
        };
      },
      // What isn't there to be seen, for the draft's `gone` (record-versions.js notes).
      gone() {
        stamp();
        const out = Versions.fresh(notesNow(), Date.now());
        for (const [name, list] of Object.entries(out))
          for (const n of list) if (isDeletion(n.h)) ledger.inDraft(name, lastOf(n.h));
        return out;
      },
      // The versions that are saved, and the saved deletions: what a draft has of them, or of what they were made from,
      // is done with.
      settled: () => [
        ...MS()
          .ownRecords()
          .filter((r) => r.gsps)
          .map(savedOf),
        ...stored(host.currentMetadata(), me()).gone,
      ],
      onUser(key, previous) {
        if (!previous) return;
        for (const kept of [hist, sure, seen, times, since]) kept.clear();
        ledger.clear();
        MS().takeRemoved();
      },
      // How many saves the user's measurements of one series are in, what an incomplete save left aside: {n, sops}.
      several() {
        const left = new Set([...(carry.get(me()) || new Map()).values()].flat());
        const { found } = accounted(host.currentMetadata(), me());
        const bySeries = new Map();
        // Only those that show something: one whose every version has a later one doesn't make two.
        const shows = (o) => found.heads.some((v) => v.sops.includes(o.sop));
        for (const o of found.objects) {
          if (!found.inForce.includes(o.sop) || !shows(o) || left.has(o.sop)) continue;
          bySeries.set(o.series, [...(bySeries.get(o.series) || []), o]);
        }
        const beside = [...bySeries.values()].filter((list) => new Set(list.map(saveIdOf)).size > 1).flat();
        return { n: new Set(beside.map(saveIdOf)).size, sops: beside.map((o) => o.sop) };
      },
      // What other windows know, from the draft: their later version of what is unsaved here is taken over, and what
      // they deleted of it goes; a deletion that was taken back there is here too. Their own new work isn't brought in.
      // part: the draft's, or nothing; said: its notes. -> {changed, deleted, reload: the study has something that
      // isn't on this page yet}
      meet(given, said) {
        stamp();
        const d = isObj(given) ? given : {};
        const theirs = (Array.isArray(d.records) ? d.records : []).filter(isObj).map((m) => ({
          root: rootOf(m.id),
          m,
          h: historyIn(d, m),
          gsps: (isObj(d.gsps) && d.gsps[m.id]) || null,
        }));
        ledger.hear(said);
        const back = ledger.withdraw([...theirs, ...ledger.heardVersions()]);
        // What says the same there may have been made from more than is known here.
        for (const r of MS().ownRecords()) {
          const mine = versionOf(r);
          for (const v of [...theirs, ...ledger.heardVersions()]) {
            if (v.root === mine.root && lastOf(v.h) === lastOf(mine.h))
              hist.set(String(r.id), Versions.join(hist.get(String(r.id)), v.h));
          }
        }
        const out = { changed: 0, deleted: 0, reload: false };
        const take = new Map();
        const wanted = []; // saved elsewhere
        for (const r of MS().ownRecords()) {
          if (r.gsps) continue;
          const id = String(r.id);
          const { root: name, h } = versionOf(r);
          const later = theirs.find((v) => v.root === name && relation(v.h, h) === "after");
          const note = ledger.laterNote({ root: name, h });
          if (!later && !note) continue;
          if (later) {
            const fields = { ...MS().recordFromWorkspace(later.m, host.ctx().studyUid) };
            delete fields.id;
            take.set(r.id, { ...fields, gsps: later.gsps });
            if (later.gsps) wanted.push(later);
            hist.set(id, Versions.join(later.h, h));
            seen.delete(id);
            out.changed += 1;
          } else {
            take.set(r.id, null);
            forget(id);
            if (isDeletion(note.h)) out.deleted += 1;
            else {
              out.changed += 1;
              wanted.push({ root: name, h: note.h });
            }
          }
        }
        MS().replaceOwn(take);
        for (const r of MS().ownRecords()) if (take.get(r.id)) seen.set(String(r.id), MS().tokenOf(r));
        if (take.size || back) follow(host.currentMetadata());
        const { heads } = stored(host.currentMetadata(), me());
        out.reload = wanted.some(
          (w) => !heads.some((v) => v.root === w.root && ["same", "after"].includes(relation(v.h, w.h))),
        );
        return out;
      },
      // An object of an earlier session that is on its way counts as stored by this one. Records that are as they are
      // in it are saved: the draft may have been written before the sink had answered.
      sent(item) {
        if (report.isIts(item.marker)) return void report.sent(item);
        sessionOf(item.user).set(item.sop, {
          sop: item.sop,
          marker: { ...item.marker, supersedes: item.supersedes },
          records: item.records,
        });
        follow(host.currentMetadata(), { only: "equal" });
      },
      hydrate(metadata) {
        if (metadata) follow(metadata);
      },
      // said: the draft's notes.
      restore(d, { gone: said = {} } = {}) {
        if (!isObj(d)) return;
        stamp();
        const records = (Array.isArray(d.records) ? d.records : []).filter(isObj);
        MS().applyRecords(records);
        if (isObj(d.gsps)) MS().applyStored(d.gsps);
        for (const id of [...hist.keys()]) forget(id);
        for (const m of records) hist.set(String(m.id), historyIn(d, m));
        for (const r of MS().ownRecords()) {
          const id = String(r.id);
          if (!hist.has(id)) hist.set(id, [MS().tokenOf(r)]);
          seen.set(id, MS().tokenOf(r));
          if (!r.gsps) ledger.inDraft(rootOf(id), ...hist.get(id));
          if (isObj(d.changedAt) && Number.isFinite(d.changedAt[id])) times.set(id, d.changedAt[id]);
        }
        part.restoreGone(said);
        // The draft's user's old objects still to supersede.
        const draft = host.ctx().draft;
        const owner = String((draft && draft.user) || me() || "").toLowerCase();
        if (owner && isObj(d.carry)) {
          const left = new Map();
          for (const [series, sops] of Object.entries(d.carry))
            if (Array.isArray(sops))
              left.set(
                series,
                sops.filter((x) => typeof x === "string"),
              );
          carry.set(owner, left);
          const ids = new Map();
          if (isObj(d.carryIds))
            for (const [sop, list] of Object.entries(d.carryIds))
              if (Array.isArray(list)) ids.set(sop, list.map(String));
          carryIds.set(owner, ids);
        }
      },
      restoreGone(said) {
        ledger.open(said);
        ledger.withdraw(MS().ownRecords().map(versionOf));
      },
    };

    // The history of a draft's measurement; of a draft without histories, only what it says now.
    function historyIn(d, m) {
      const token = Versions.markToken(m);
      const h = isObj(d.hist) && Array.isArray(d.hist[m.id]) ? d.hist[m.id].map(String) : [];
      return Versions.extend(h, token);
    }
    return part;
  }

  return { create };
});
