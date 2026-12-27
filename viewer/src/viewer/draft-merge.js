/**
 * Two copies of one user's unsaved work as one: what this viewer has and what the draft has from another window, or
 * from an earlier session. Plain data, by one rule (record-versions.js): a version that another one was made from is
 * replaced by it, two that don't know of each other are both kept, and what is missing in one of them says nothing.
 *
 * entry: {parts: {<part>: its draft()}, changedAt, gone?: {<part>: notes}, previousReport?: [report text], clean?,
 * downloaded?}. A part's `hist` is its records' histories: by measurement id, by key image (and "title"), of the report
 * as a whole. Of a draft without them each record is only known to be what it says.
 *
 * Global `DVDraftMerge` (classic script, after record-versions.js; module.exports in node):
 *   mergeEntries(a, b, {settled, base, keyOf}) | hasWork(entry) | reportHistory(report) | keyHistory(part, key) |
 *   titleHistory(part)
 */
(function (root, factory) {
  const api = factory(
    typeof module === "object" && module.exports ? require("./record-versions.js") : root.DVRecordVersions,
  );
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVDraftMerge = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (Versions) {
  "use strict";

  const { relation, rootOf, lastOf } = Versions;
  const KEY = "k"; // a key image says one thing: that it is one
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const listOf = (v) => (Array.isArray(v) ? v : []);
  const nonEmpty = (v) => isObj(v) && Object.keys(v).length > 0;
  const timeOf = (v) => (isObj(v) && Number.isFinite(v.changedAt) ? v.changedAt : 0);
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const words = (h) => listOf(h).filter((token) => typeof token === "string" && token);

  // ---- histories in a draft ----

  const reportHistory = (r) =>
    Versions.extend(words(r.hist), Versions.reportToken({ ...r, measurementIds: r.chosen ? r.measurementIds : null }));
  const keyHistory = (part, key) => (isObj(part.hist) && words(part.hist[key]).length ? words(part.hist[key]) : [KEY]);
  const titleHistory = (part) => {
    const value = String((part.title && part.title.value) || "");
    return Versions.extend(isObj(part.hist) ? words(part.hist.title) : [], value || "-");
  };

  // Whether `h` has all that `other` was made from.
  const hasAll = (h, other) => Versions.join(h, other).length === h.length;

  // Without what this viewer has saved, or made a later version of. One that says the same and was made from more is
  // another one: it was deleted and made again, say, and the deletion may be saved where this viewer hasn't looked yet.
  const without = (list, settled) =>
    list.filter(
      (v) =>
        !settled.some((s) => {
          const how = s.root === v.root ? relation(s.h, v.h) : "";
          return how === "after" || (how === "same" && hasAll(s.h, v.h));
        }),
    );

  // ---- measurements ----

  function measurementsIn(part, from) {
    return listOf(part.records)
      .filter(isObj)
      .map((record) => {
        const id = String(record.id);
        const at = (map) => (isObj(map) ? map[id] : undefined);
        const h = Versions.extend(words(at(part.hist)), Versions.markToken(record));
        return { root: rootOf(id), id, record, h, from, at: at(part.changedAt), gsps: at(part.gsps) || null };
      });
  }

  // -> {part, fromB: how many came from `b`}
  function mergeMeasurements(a, b, notes, settled) {
    const sides = [a, b].filter(isObj);
    const list = [
      ...(isObj(a) ? measurementsIn(a, "a") : []),
      ...without(isObj(b) ? measurementsIn(b, "b") : [], settled),
    ];
    const left = Versions.mergeVersions(list, notes, (first, other) =>
      hasAll(first.h, other.h) ? first : { ...first, gsps: other.gsps },
    );
    const used = new Set(left.filter((v) => v.from === "a").map((v) => v.id));
    const part = { records: [], gsps: {}, changedAt: {}, hist: {} };
    for (const v of left) {
      let id = v.id;
      if (v.from === "b") {
        // Another version has the id here.
        id = [v.id, v.root].find((x) => !used.has(x)) || Versions.versionId(v.root, lastOf(v.h));
        while (used.has(id)) id += "0";
        used.add(id);
      }
      part.records.push({ ...v.record, id });
      if (v.gsps) part.gsps[id] = v.gsps;
      if (Number.isFinite(v.at)) part.changedAt[id] = v.at;
      part.hist[id] = v.h;
    }
    for (const name of ["carry", "carryIds"]) {
      const all = {};
      for (const side of sides) {
        for (const [key, sops] of Object.entries(isObj(side[name]) ? side[name] : {}))
          all[key] = [...new Set([...(all[key] || []), ...listOf(sops).map(String)])];
      }
      if (nonEmpty(all)) part[name] = all;
    }
    return { part, fromB: left.filter((v) => v.from === "b").length, unsaved: left.some((v) => !v.gsps) };
  }

  // ---- key images ----

  // -> {part, added: how many key images came from `b`, left: whether anything of `b` is}
  function mergeKeyImages(a, b, notes, settled, keyOf, bNewer) {
    const itemsIn = (part, from) =>
      listOf(part.items).map((item) => ({ root: keyOf(item), item, h: keyHistory(part, keyOf(item)), from }));
    const titleIn = (part, from) =>
      isObj(part.title) ? [{ root: "title", title: part.title, h: titleHistory(part), from }] : [];
    const mine = isObj(a) ? [...itemsIn(a, "a"), ...titleIn(a, "a")] : [];
    const theirs = without(isObj(b) ? [...itemsIn(b, "b"), ...titleIn(b, "b")] : [], settled);
    const left = Versions.mergeVersions([...mine, ...theirs], notes);
    const items = left.filter((v) => v.item);
    const titles = left.filter((v) => v.title);
    const title = titles.find((v) => v.from === (bNewer ? "b" : "a")) || titles[0];
    const [x, y] = [isObj(a) ? a : {}, isObj(b) ? b : {}];
    const hist = Object.fromEntries(items.map((v) => [v.root, v.h]));
    if (title) hist.title = titles.reduce((h, v) => Versions.join(h, v.h), title.h);
    const part = {
      items: items.map((v) => v.item),
      title: title ? title.title : x.title || y.title,
      base: x.base || y.base || null,
      hist,
    };
    const added = items.filter((v) => v.from === "b").length;
    return { part, added, fromB: added > 0 || (!!title && title.from === "b"), left: theirs.length > 0 };
  }

  // ---- the report ----

  const reportFields = (r) => ({
    findings: String(r.findings || ""),
    impression: String(r.impression || ""),
    ...(r.chosen ? { measurementIds: listOf(r.measurementIds).map(String), chosen: true } : {}),
  });
  const earlier = (v) => ({ ...reportFields(v.report), changedAt: timeOf(v.report), hist: v.h });

  // Of the texts that don't know of each other the one that was changed last is the report's, and the others are kept
  // beside it. -> {report (or null), fromB, others: [earlier text], kept: whether one was put beside it here}
  function mergeReports(a, b, notes, settled) {
    const versionsIn = (entry, from) => {
      const main = isObj(entry.parts) && isObj(entry.parts.report) ? [entry.parts.report] : [];
      return [...main, ...listOf(entry.previousReport).filter(isObj)].map((report) => ({
        root: "report",
        report,
        h: reportHistory(report),
        from,
        main: main.includes(report),
      }));
    };
    const empty = (v) => !v.main && !v.report.findings && !v.report.impression;
    const list = [...versionsIn(a, "a"), ...without(versionsIn(b, "b"), settled)].filter((v) => !empty(v));
    const left = Versions.mergeVersions(list, notes, (first, other) => (first.main || !other.main ? first : other));
    const mains = left.filter((v) => v.main);
    const main = mains.reduce((best, v) => (!best || timeOf(v.report) > timeOf(best.report) ? v : best), null);
    const others = left.filter((v) => v !== main);
    return {
      report: main ? { ...main.report, hist: main.h } : null,
      fromB: !!main && main.from === "b",
      others: others.map(earlier),
      kept: mains.length > 1,
    };
  }

  // ---- segmentations, and parametric maps ----

  // Each has its versions in itself (segmentation-part.js). Two that don't know of each other are both kept, the stored one under an id
  // that follows from what it is, so that every window gives it the same. -> {part, fromB}
  function mergeSegmentations(a, b, settled) {
    const listIn = (part) => listOf(isObj(part) ? part.list : null).filter((e) => isObj(e) && e.id);
    const token = (e) => `${e.gone ? "-" : ""}${e.sum}`;
    const knows = (e, other) => token(e) === token(other) || listOf(e.was).includes(token(other));
    const list = listIn(a);
    let fromB = 0;
    for (const e of listIn(b)) {
      if (settled.some((s) => s.id === e.id && listOf(s.sums).includes(token(e)))) continue;
      const at = list.findIndex((x) => x.id === e.id);
      if (at >= 0 && (knows(list[at], e) || (e.gone && !knows(e, list[at])))) continue;
      fromB += 1;
      if (at < 0) list.push(e);
      else if (knows(e, list[at])) list[at] = e;
      else {
        const id = `2.25.${BigInt(`0x${/^[0-9a-f]+$/.test(e.sum) ? e.sum : "0"}`)}`;
        if (list.some((x) => x.id === id)) fromB -= 1;
        else list.push({ ...e, id });
      }
    }
    return { part: { list }, fromB };
  }

  // ---- entries ----

  /** Whether an entry has work, and not only notes of what is gone. */
  const hasWork = (e) =>
    isObj(e) &&
    (nonEmpty(e.parts) || !!e.previousReport || !!e.downloaded || (Array.isArray(e.outbox) && e.outbox.length > 0));

  /**
   * `a` this viewer's, `b` the stored one. settled: {<part>: [{root, h}]}: what this viewer has saved; base: its own
   * last write (for the parts of a host's own, which have no histories); keyOf(item): a key image's key. -> an entry
   * with `_merge` {measurements, keyImages, segmentations, parametricMaps: how many came from b; report: whether it is b's; reportKept}
   */
  function mergeEntries(a, b, { settled = {}, base = null, keyOf } = {}) {
    const pa = (a && a.parts) || {};
    const pb = (b && b.parts) || {};
    const bNewer = timeOf(b) > timeOf(a);
    const out = {};
    const info = { measurements: 0, keyImages: 0, segmentations: 0, parametricMaps: 0, report: false, reportKept: false };
    const done = (name) => listOf(settled[name]);
    const notesOf = (name) =>
      Versions.mergeNotes(isObj(a.gone) ? a.gone[name] : null, isObj(b.gone) ? b.gone[name] : null);
    const whole = (name) => listOf(b.clean).includes(name) || (!!b.downloaded && !(isObj(base) && base.downloaded));
    const versions = {};
    const fromB = {}; // part -> whether anything in it is of `b` alone
    const mine = (name) => isObj(base) && isObj(base.parts) && same(base.parts[name], pb[name]);
    for (const name of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
      const x = pa[name];
      const y = pb[name];
      if (name === "measurements" && (isObj(x) || isObj(y))) {
        const m = mergeMeasurements(x, y, notesOf(name), whole(name) ? [] : done(name));
        if (isObj(x) || m.unsaved || m.part.carry || (whole(name) && m.part.records.length)) out[name] = m.part;
        info.measurements = m.fromB;
        fromB[name] = m.fromB > 0;
        versions[name] = m.part.records.map((r) => ({ root: rootOf(r.id), h: m.part.hist[r.id] }));
      } else if (name === "keyImages" && (isObj(x) || isObj(y))) {
        const m = mergeKeyImages(x, y, notesOf(name), whole(name) ? [] : done(name), keyOf, bNewer);
        if (isObj(x) || m.left) out[name] = m.part;
        info.keyImages = m.added;
        fromB[name] = m.fromB;
        versions[name] = Object.entries(m.part.hist).map(([key, h]) => ({ root: key, h }));
      } else if ((name === "segmentations" || name === "parametricMaps") && (isObj(x) || isObj(y))) {
        const m = mergeSegmentations(x, y, whole(name) ? [] : done(name));
        if (isObj(x) || m.part.list.length) out[name] = m.part;
        info[name] = m.fromB;
        fromB[name] = m.fromB > 0;
      } else if (name === "report") continue;
      else if (x !== undefined || !mine(name)) {
        fromB[name] = x === undefined || (y !== undefined && bNewer && !mine(name));
        out[name] = fromB[name] ? y : x;
      }
    }
    const r = mergeReports(a, b, notesOf("report"), whole("report") ? [] : done("report"));
    if (r.report) out.report = r.report;
    info.report = r.fromB;
    fromB.report = r.fromB || r.kept;
    info.reportKept = r.kept;
    versions.report = [...(r.report ? [r.report] : []), ...r.others].map((v) => ({ root: "report", h: v.hist }));
    const gone = {};
    for (const name of new Set([...Object.keys(a.gone || {}), ...Object.keys(b.gone || {})])) {
      const left = Versions.notesLeft(notesOf(name), [...(versions[name] || []), ...done(name)]);
      if (nonEmpty(left)) gone[name] = left;
    }
    // Only as it was sent: in every side that something in the part is of.
    const asSent = (e, name) => listOf(e.clean).includes(name);
    const clean = Object.keys(out).filter(
      (name) =>
        (pa[name] === undefined || asSent(a, name)) &&
        (pb[name] === undefined || asSent(b, name) || (pa[name] !== undefined && !fromB[name])),
    );
    const downloaded = a.downloaded || (b.downloaded && !(isObj(base) && base.downloaded));
    return {
      parts: out,
      changedAt: Math.max(timeOf(a), timeOf(b)),
      ...(clean.length ? { clean } : {}),
      ...(r.others.length ? { previousReport: r.others } : {}),
      ...(nonEmpty(gone) ? { gone } : {}),
      ...(downloaded ? { downloaded: true } : {}),
      _merge: info,
    };
  }

  return { KEY, mergeEntries, hasWork, reportHistory, keyHistory, titleHistory };
});
