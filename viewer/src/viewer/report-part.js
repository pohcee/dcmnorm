/**
 * The save controller's part for the report (study-save.js, "part"; the Report tab, src/viewer/report-tab.js): one
 * Comprehensive SR per save. `view` is the tab:
 *   fields() -> {findings, impression, measurementIds: string[], chosen: boolean}   chosen: the ticked measurements
 *     were chosen (by the user, a stored report or a draft), not the default (the user's own)
 *   fill(record | null)   shows {findings, impression, measurementIds | null (the default)}; null: an empty report
 *   measurements(ids, metadata) -> request measurements (DVObjects.buildReportSr)
 *   refresh()   redraws the tab's saved state
 *   wantsPdf() -> boolean   "Also save a PDF" is ticked (optional; the PDF is made only when the sink can store one)
 *   setPdf(boolean)         ticks or unticks it (optional; a restored draft)
 *   versioned(ids) -> ids   those that are one of several versions of a measurement (optional)
 * The text has a history (record-versions.js): what it was made from, so that no text is ever replaced by one that
 * didn't know it.
 *   - Untouched fields follow the user's newest report. Text of the user's stays.
 *   - Other texts of the user's that the one in the fields doesn't know, in the study or in a draft, are others(): the
 *     tab shows them, and the reader takes one, keeps this one or joins them (choose). Until then no report is saved,
 *     and none is superseded.
 *   - A report is written only when it was edited in this window, or with the tab's own "Save report" (withheld).
 * Dirty: the text or the ticked measurements differ from the stored report that the fields are of (with none stored:
 * any text or a chosen measurement); or the reader has chosen between several in force.
 * PDF: with "Also save a PDF" ticked, the save also stores the report as an Encapsulated PDF
 * (DVObjects.renderReportPdf, buildEncapsulatedPdf), superseding the user's previous report PDF (marker set "pdf") as
 * the SR does the previous SR. Unticked, the SR's own marker supersedes the user's current report PDF (and this
 * session's last one): a PDF older than the newest report would misrepresent it (the file stays; it is only hidden).
 * The SR and its PDF go out in one sink.store (one download, one zip, for a DownloadSink), so their order can't be
 * relied on: when the SR fails to store and the PDF is stored, that PDF names an SR that isn't there and has superseded
 * the previous PDF. It is short-lived: the report stays dirty (its SR is still the old one) and the next save
 * supersedes that PDF too (it is this session's last PDF), with or without a new one. Storing the PDF only after its SR
 * would need a second store, so a second download.
 * The box's state is kept in the draft (`pdf`).
 * Ticked, the report is also dirty while the user's newest PDF is not of their newest report; a save then makes only
 * the PDF (of the stored report) when the text and the ticks are unchanged.
 *
 * Global `DVReportPart` (classic script, after record-versions.js and draft-merge.js, before study-save.js;
 * module.exports in node):
 *   create(host, view) -> the part. host: what study-save.js gives its parts (`host` there)
 */
(function (root, factory) {
  const api =
    typeof module === "object" && module.exports
      ? factory(root, require("./record-versions.js"), require("./draft-merge.js"))
      : factory(root, root.DVRecordVersions, root.DVDraftMerge);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVReportPart = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root, Versions, DraftMerge) {
  "use strict";
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const { relation, lastOf, reportToken } = Versions;
  const SR_CLASS = "1.2.840.10008.5.1.4.1.1.88.33";
  const ROOT = "report";
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const str = (v) => (typeof v === "string" ? v : "");
  const listOf = (v) => (Array.isArray(v) ? v : []);
  const recordOf = (r) =>
    isObj(r) && r.kind === "report"
      ? {
          findings: str(r.findings),
          impression: str(r.impression),
          measurementIds: listOf(r.measurementIds).map(String),
          savedAt: str(r.savedAt),
          by: str(r.by),
        }
      : null;
  const sameIds = (a, b) => a.length === b.length && a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));

  function create(host, view) {
    const me = () => host.ctx().me;
    const session = new Map(); // what this session stored: sop -> {sop, series, savedAt, record, supersedes}
    let storedPdf = null; // the PDF this session stored last: {sop, sr: the SR it was made from, savedAt, supersedes}
    let h = []; // the history of what the fields say; []: nothing was ever in them
    let touched = false; // edited, or chosen, in this window since it was last saved or taken over
    // User -> the text (its token) that they last had edited here: theirs again when they are back.
    const edited = new Map();
    // When the text, the ticks or the PDF choice last changed (ms): which of two drafts is shown first.
    let editedAt = 0;
    const ledger = Versions.createLedger();
    const since = new Map(); // a saved report's note -> when it was first made (ms)

    const pdfOf = () => typeof view.wantsPdf === "function" && !!view.wantsPdf();
    const wantsPdf = () => pdfOf() && host.can("pdf");
    function fields() {
      const f = view.fields() || {};
      return {
        findings: str(f.findings),
        impression: str(f.impression),
        measurementIds: listOf(f.measurementIds).map(String),
        chosen: !!f.chosen,
      };
    }
    const tokenOf = (f) => reportToken({ ...f, measurementIds: f.chosen ? f.measurementIds : null });
    const recordToken = (record) => tokenOf({ ...record, chosen: true });
    const editSig = () => JSON.stringify([tokenOf(fields()), pdfOf()]);
    let lastSig = JSON.stringify([tokenOf({ findings: "", impression: "", chosen: false }), false]);
    // With no measurements chosen, a save writes those that are there: what it would have written of the fields when
    // last looked at. A later text was made from that too, wherever it is saved.
    let asSaved = null;
    const past = () => (asSaved ? Versions.extend(h, asSaved) : h);
    function look() {
      const f = fields();
      asSaved = f.chosen ? null : recordToken(f);
    }
    function noteEdit() {
      const sig = editSig();
      if (sig === lastSig) {
        look();
        return;
      }
      editedAt = Date.now();
      lastSig = sig;
      edit();
      if (tokenOf(fields()) !== lastOf(h)) h = Versions.extend(h.length ? past() : h, tokenOf(fields()));
      look();
    }
    function edit() {
      touched = true;
      edited.set(me(), tokenOf(fields()));
    }
    // The fields show `record` (its history: of), and the reader has not edited it.
    function show(record, of) {
      view.fill(record);
      h = record ? Versions.extend(of, tokenOf(fields())) : [];
      look();
      lastSig = editSig();
      touched = false;
    }
    const refresh = () => {
      if (typeof view.refresh === "function") view.refresh();
    };

    // ---- stored reports ----

    const ownPdfs = (metadata, user) => {
      const replaced = new Set([...session.values()].flatMap((o) => o.supersedes));
      return host.inForce(metadata, user, "pdf", storedPdf).filter((o) => !replaced.has(o.sop));
    };
    function lineage(metadata, notes = ledger.told()) {
      const objects = [];
      const add = (o) =>
        objects.push({
          ...o,
          versions: [{ root: ROOT, token: recordToken(o.record), at: o.savedAt, record: o.record, series: o.series }],
        });
      for (const o of metadata && me() ? host.objectsApi().ownObjects(metadata, me(), "sr") : []) {
        const record = o.set === "sr" ? recordOf(o.records) : null;
        if (record)
          add({
            sop: o.sop,
            series: o.series,
            savedAt: host.savedAtOf(o),
            record,
            supersedes: listOf(o.marker.supersedes),
          });
      }
      for (const o of session.values()) if (!objects.some((x) => x.sop === o.sop)) add(o);
      const found = Versions.lineage(objects, notes);
      // A saved report is also what the same text is with no measurements chosen yet: that becomes the former when it
      // is saved.
      const unchosen = new Map(objects.map((o) => [recordToken(o.record), tokenOf({ ...o.record, chosen: false })]));
      const whole = (list) => {
        for (const v of list)
          v.h = v.h.reduce(
            (all, t) => (unchosen.has(t) ? Versions.extend(Versions.extend(all, unchosen.get(t)), t) : [...all, t]),
            [],
          );
      };
      for (const list of [found.heads, found.gone, found.there]) whole(list);
      return found;
    }
    const headsNow = () => lineage(host.currentMetadata()).heads;
    const newest = (heads) => heads.reduce((best, v) => (!best || v.at >= best.at ? v : best), null);
    const shown = (heads) => heads.find((v) => v.token === lastOf(h));
    // Fields that say what a stored report does, with nothing chosen: they are that report.
    function take(heads) {
      if (!h.length || shown(heads)) return;
      const same = heads.find((v) => !differs(fields(), v));
      if (same) show(same.record, Versions.join(h, same.h));
    }
    const known = (v) => ["same", "after"].includes(relation(h, v.h));
    // Every report in force that the text was made from, or chosen over: those that one of these replaced without
    // saying so too.
    function knownInForce({ heads, there }) {
      const mine = heads.filter(known);
      return there.filter((v) => mine.some((x) => ["same", "after"].includes(relation(x.h, v.h))));
    }
    // The stored report that the fields are of, or were made from; with neither, the newest.
    function baseline(heads = headsNow()) {
      const v = shown(heads) || newest(heads.filter(known)) || newest(heads);
      return v ? { sop: v.sops[0], series: v.series, savedAt: v.at, record: v.record } : null;
    }
    function differs(f, base) {
      if (!base) return !!(f.findings.trim() || f.impression.trim() || (f.chosen && f.measurementIds.length));
      const r = base.record;
      return f.findings !== r.findings || f.impression !== r.impression || !sameIds(f.measurementIds, r.measurementIds);
    }
    // Text in the fields that isn't in the study.
    const unsaved = (heads = headsNow()) => {
      const base = baseline(heads);
      return differs(fields(), base) && !(h.length === 0 && !!base);
    };

    // ---- other texts ----

    const textOf = (v) => ({
      findings: str(v.findings),
      impression: str(v.impression),
      chosen: Array.isArray(v.measurementIds),
      measurementIds: listOf(v.measurementIds).map(String),
    });
    const asRecord = (v) => ({
      findings: str(v.findings),
      impression: str(v.impression),
      measurementIds: Array.isArray(v.measurementIds) ? v.measurementIds.map(String) : null,
    });
    const isNew = (v) => ["after", "beside"].includes(relation(v.h, h));
    /**
     * The user's texts that the one in the fields doesn't know:
     * [{key, from: "study" | "draft", findings, impression, measurementIds, savedAt, by, h}].
     */
    function others() {
      const heads = headsNow();
      const drafted = listOf(host.ctx().previousReport).map((r) => DraftMerge.reportHistory(r));
      const replaced = (v) => drafted.some((of) => relation(of, v.h) === "after");
      const out = heads
        .filter((v) => isNew(v) && !replaced(v))
        .map((v) => ({
          key: v.token,
          from: "study",
          ...textOf(v.record),
          savedAt: v.record.savedAt || v.at,
          by: v.record.by,
          h: v.h,
        }));
      for (const r of listOf(host.ctx().previousReport)) {
        const v = { h: DraftMerge.reportHistory(r) };
        if (
          !isNew(v) ||
          heads.some((x) => ["same", "after"].includes(relation(x.h, v.h))) ||
          out.some((x) => x.key === lastOf(v.h))
        )
          continue;
        out.push({
          key: lastOf(v.h),
          from: "draft",
          ...textOf({ ...r, measurementIds: r.chosen ? r.measurementIds : null }),
          savedAt: "",
          by: "",
          h: v.h,
        });
      }
      return out;
    }
    // Drafted texts that what is here was made from are done with.
    function trim() {
      const c = host.ctx();
      const heads = headsNow();
      c.previousReport = listOf(c.previousReport).filter((r) => {
        const v = { h: DraftMerge.reportHistory(r) };
        return isNew(v) && !heads.some((x) => ["same", "after"].includes(relation(x.h, v.h)));
      });
    }
    // how: "take" the other text, "keep" this one, "join" both. -> whether there was such a text
    function choose(key, how) {
      noteEdit();
      const other = others().find((v) => v.key === key);
      if (!other) return false;
      const mine = fields();
      const h0 = h.length ? past() : [tokenOf(mine)];
      if (how === "take") {
        view.fill(asRecord(other.chosen ? other : { ...other, measurementIds: null }));
        h = Versions.join(Versions.extend(other.h, tokenOf(fields())), h0);
      } else if (how === "join") {
        const both = (a, b) => [a, b].filter((t, i, all) => t.trim() && all.indexOf(t) === i).join("\n\n");
        const ids =
          mine.chosen || other.chosen ? [...new Set([...mine.measurementIds, ...other.measurementIds])] : null;
        view.fill({
          findings: both(mine.findings, other.findings),
          impression: both(mine.impression, other.impression),
          measurementIds: ids,
        });
        h = Versions.extend(Versions.join(h0, other.h), tokenOf(fields()));
      } else h = Versions.join(h.length ? h : [tokenOf(mine)], other.h);
      edit();
      editedAt = Date.now();
      look();
      lastSig = editSig();
      trim();
      host.changed();
      refresh();
      return true;
    }

    // Brings the fields in step with the study: untouched ones show the newest report; text of the user's stays, unless
    // a saved report was made from it.
    function sync(metadata) {
      if (!metadata || !me()) return;
      noteEdit();
      const { heads, gone } = lineage(metadata);
      take(heads);
      const here = shown(heads);
      const later = h.length ? newest(heads.filter((v) => relation(v.h, h) === "after")) : null;
      // As it was sent, and done with: it was replaced since, by one that needn't say what it had.
      const replaced =
        !here &&
        !later &&
        asSent !== null &&
        asSent === lastOf(h) &&
        !touched &&
        heads.length > 0 &&
        !host.sentSet(me(), "sr").length;
      if (later && !here) show(later.record, later.h);
      else if (replaced) show(newest(heads).record, newest(heads).h);
      else if (here) {
        h = Versions.join(h, here.h);
        const top = newest(heads.filter((v) => v === here || !known(v)));
        if (!touched && top !== here) show(top.record, top.h);
      } else if (heads.length && !touched && (!h.length || !unsavedText)) {
        const top = newest(heads);
        show(top.record, top.h);
      }
      unsavedText = !shown(headsNow()) && h.length > 0;
      ledger.settle(heads, gone);
      trim();
    }
    let asSent = null; // the text (its token) of a draft that had it only as it was sent
    let unsavedText = false; // the fields hold a text that no stored report has

    // ---- the PDF ----

    // The SR the user's newest PDF was made from: the metadata's, unless this session stored a newer one.
    function pdfSource(metadata, user) {
      const own = host.newestOf(ownPdfs(metadata, user));
      const fromStudy = own
        ? {
            sop: own.sop,
            sr: own.records && typeof own.records.sr === "string" ? own.records.sr : null,
            savedAt: host.savedAtOf(own),
          }
        : null;
      const here = storedPdf && !host.replacedIn(metadata, user).has(storedPdf.sop);
      return here && (!fromStudy || fromStudy.sop === storedPdf.sop || storedPdf.savedAt > fromStudy.savedAt)
        ? storedPdf
        : fromStudy;
    }
    // Ticked, and the newest stored report has no PDF of its own yet.
    function pdfStale(metadata, user, base) {
      if (!base || !wantsPdf()) return false;
      const pdf = pdfSource(metadata, user);
      return !pdf || pdf.sr !== base.sop || host.mustBuildAgain(pdf.sop);
    }
    const pdfsBefore = (c, prior) =>
      host.withHidden([
        ...ownPdfs(c.metadata, c.user).map((o) => o.sop),
        ...(prior ? [prior.sop] : []),
        ...host.sentSet(c.user, "pdf").map((item) => item.sop),
      ]);
    const supersededBy = (o) => listOf((host.markerJson(o) || {}).supersedes);

    // The report as a PDF, encapsulated: supersedes the user's previous report PDF(s).
    function buildPdf(c, f, measurements, source) {
      const O = host.objectsApi();
      const supersedes = pdfsBefore(c, pdfSource(c.metadata, c.user));
      const B = root.DVBranding;
      const branding = B && typeof B.current === "function" ? B.current() : undefined;
      const pdf = O.renderReportPdf({
        facts: c.facts,
        report: { findings: f.findings, impression: f.impression },
        measurements,
        by: c.by || c.user,
        savedAt: c.now.toISOString(),
        branding,
        metadata: c.metadata,
      });
      return O.buildEncapsulatedPdf({
        facts: c.facts,
        metadata: c.metadata,
        pdf,
        title: "Diagnostic Imaging Report",
        by: c.by,
        user: c.user,
        supersedes,
        source,
        now: c.now,
      });
    }
    // Only the PDF is missing: one of the stored report, nothing else.
    function buildPdfAlone(c, base) {
      let pdf;
      try {
        pdf = buildPdf(c, base.record, view.measurements(base.record.measurementIds, c.metadata) || [], {
          sop: base.sop,
          sopClass: SR_CLASS,
        });
      } catch (error) {
        if (root.console) root.console.warn("[save] the report PDF could not be made:", error);
        return { objects: [], skipped: [{ reason: "pdf_failed" }] };
      }
      return {
        objects: [pdf],
        skipped: [],
        onStored(result) {
          if (result.stored.includes(pdf.sopInstanceUid)) {
            storedPdf = {
              sop: pdf.sopInstanceUid,
              sr: base.sop,
              savedAt: c.now.toISOString(),
              supersedes: supersededBy(pdf),
            };
          }
          refresh();
        },
      };
    }

    // More than one in force, and none that the reader hasn't seen: the next save makes them one.
    const needsSr = (found, base) =>
      unsaved(found.heads) ||
      !!(base && host.mustBuildAgain(base.sop)) ||
      (found.there.length > 1 && found.heads.every(known));

    return {
      name: "report",
      dirty() {
        const found = lineage(host.currentMetadata());
        const base = baseline(found.heads);
        return { savable: needsSr(found, base) || pdfStale(host.currentMetadata(), me(), base) ? 1 : 0 };
      },
      // Why a save doesn't send it, or "". only: the parts that the reader asked to save ("Save report"), if not all.
      withheld(only) {
        noteEdit();
        const n = others().length;
        if (n) {
          return tn(
            "The report isn't saved: there is another text of it, written without knowing this one; read and choose in the Report tab, then save",
            "The report isn't saved: there are {n} other texts of it, written without knowing this one; read and choose in the Report tab, then save",
            n,
          );
        }
        const found = lineage(host.currentMetadata());
        const base = baseline(found.heads);
        // (Also one that failed after it was sent: it is in the draft, and the reader saves it, here or where it was
        // written.)
        if (touched || (only && only.includes("report")) || !needsSr(found, base)) return "";
        return t("The unsaved report wasn't changed in this window, so it isn't saved with the rest; Save report in the Report tab saves it");
      },
      others,
      choose,
      // The saved state the tab shows: {savedAt, by} of the user's newest report, or null.
      stored() {
        const base = host.ctx() ? baseline() : null;
        return base ? { savedAt: base.record.savedAt || base.savedAt, by: base.record.by } : null;
      },
      build(c) {
        const O = host.objectsApi();
        const f = fields();
        const found = lineage(c.metadata);
        const base = baseline(found.heads);
        if (!needsSr(found, base) && pdfStale(c.metadata, c.user, base)) return buildPdfAlone(c, base);
        // Unticked: the user's current PDF is of an older report, so the SR hides it.
        const onWay = (set) => host.sentSet(c.user, set).map((item) => item.sop);
        const stalePdfs = wantsPdf()
          ? []
          : [...ownPdfs(c.metadata, c.user).map((o) => o.sop), ...(storedPdf ? [storedPdf.sop] : []), ...onWay("pdf")];
        // Only reports that the reader has seen: what the text was made from, or chosen over.
        const seen = knownInForce(found).flatMap((v) => v.sops);
        const unseen = found.there.flatMap((v) => v.sops).filter((sop) => !seen.includes(sop));
        const supersedes = host.withHidden([
          ...seen,
          ...onWay("sr").filter((sop) => !unseen.includes(sop)),
          ...stalePdfs,
        ]);
        const requested = view.measurements(f.measurementIds, c.metadata) || [];
        const built = O.buildReportSr({
          facts: c.facts,
          metadata: c.metadata,
          report: { findings: f.findings, impression: f.impression },
          measurements: requested,
          by: c.by,
          user: c.user,
          supersedes,
          predecessor: base && seen.includes(base.sop) ? { series: base.series, sop: base.sop } : undefined,
          now: c.now,
        });
        const record = recordOf(host.recordsJson(built));
        const before = h;
        // The PDF of this report (the measurements the SR holds), in the same store.
        const skipped = [];
        let pdf = null;
        if (wantsPdf()) {
          const inSr = new Set(record ? record.measurementIds : []);
          try {
            pdf = buildPdf(
              c,
              f,
              requested.filter((m) => m && inSr.has(String(m.id))),
              { sop: built.sopInstanceUid, sopClass: SR_CLASS },
            );
          } catch (error) {
            if (root.console) root.console.warn("[save] the report PDF could not be made:", error);
            skipped.push({ reason: "pdf_failed" });
          }
        }
        return {
          objects: pdf ? [built, pdf] : [built],
          skipped,
          onStored(result) {
            const srStored = result.stored.includes(built.sopInstanceUid);
            if (pdf && result.stored.includes(pdf.sopInstanceUid)) {
              storedPdf = {
                sop: pdf.sopInstanceUid,
                sr: built.sopInstanceUid,
                savedAt: c.now.toISOString(),
                supersedes: supersededBy(pdf),
              };
            } else if (!pdf && stalePdfs.length && srStored) storedPdf = null; // superseded by the SR
            if (!srStored || !record) {
              refresh();
              return;
            }
            noteEdit();
            session.set(built.sopInstanceUid, {
              sop: built.sopInstanceUid,
              series: built.seriesInstanceUid,
              savedAt: c.now.toISOString(),
              record,
              supersedes,
            });
            // Unchanged since it was built: the ticks become what the report holds (a measurement it could not take is
            // no longer ticked, so the report is not dirty for it).
            const now = fields();
            const saved = Versions.extend(before, recordToken(record));
            if (
              now.findings === f.findings &&
              now.impression === f.impression &&
              sameIds(now.measurementIds, f.measurementIds)
            )
              show(record, saved);
            else h = Versions.extend(Versions.join(saved, h), tokenOf(now));
            unsavedText = touched;
            trim();
            refresh();
          },
        };
      },
      // As measurements: the report, or its PDF, of an earlier session that is on its way.
      sent(item) {
        const savedAt = host.savedAtOf(item);
        if (item.marker.set === "pdf") {
          if (!host.laterSent(storedPdf, item)) return;
          const supersedes = [...new Set([...item.supersedes, ...((storedPdf && storedPdf.supersedes) || [])])];
          storedPdf = {
            sop: item.sop,
            sr: item.records && typeof item.records.sr === "string" ? item.records.sr : null,
            savedAt,
            supersedes,
          };
          return;
        }
        const record = recordOf(item.records);
        if (!record) return;
        session.set(item.sop, { sop: item.sop, series: item.series, savedAt, record, supersedes: item.supersedes });
        const here = shown(headsNow());
        if (here) h = Versions.join(h, here.h);
      },
      several() {
        const sops = lineage(host.currentMetadata()).there.flatMap((v) => v.sops);
        return { n: sops.length, sops };
      },
      onSent: refresh,
      // Another window's report, from the draft: a later version of the text here is taken over; one that doesn't know
      // it is beside it (others). notes: what is saved; previous: the draft's other texts.
      meet(given, notes, previous) {
        noteEdit();
        ledger.hear(notes);
        const out = { changed: 0, deleted: 0, reload: false };
        const heads = headsNow();
        if (!unsaved(heads) && !touched) return out;
        const c = host.ctx();
        const theirs = [...(isObj(given) ? [given] : []), ...listOf(previous).filter(isObj)].map((r) => ({
          r,
          h: DraftMerge.reportHistory(r),
        }));
        for (const v of theirs) {
          ledger.learn(ROOT, v.h);
          if (h.length && lastOf(v.h) === lastOf(h)) h = Versions.join(h, v.h);
        }
        const later = theirs.find((v) => relation(v.h, h) === "after");
        if (later) {
          show(asRecord({ ...later.r, measurementIds: later.r.chosen ? later.r.measurementIds : null }), later.h);
          editedAt = Number.isFinite(later.r.changedAt) ? later.r.changedAt : editedAt;
          unsavedText = true;
          out.changed = 1;
        }
        for (const v of theirs) {
          if (
            relation(v.h, h) !== "beside" ||
            listOf(c.previousReport).some((r) => lastOf(DraftMerge.reportHistory(r)) === lastOf(v.h))
          )
            continue;
          const { findings, impression, measurementIds, chosen, changedAt } = v.r;
          c.previousReport = [
            ...listOf(c.previousReport),
            { findings, impression, ...(chosen ? { measurementIds, chosen } : {}), changedAt, hist: v.h },
          ];
        }
        c.previousReport = listOf(c.previousReport).filter(
          (r, i, all) =>
            !all.some((x) => x !== r && relation(DraftMerge.reportHistory(x), DraftMerge.reportHistory(r)) === "after"),
        );
        trim();
        out.reload = ledger
          .heardVersions()
          .some(
            (n) =>
              relation(n.h, h) !== "before" &&
              relation(n.h, h) !== "same" &&
              !heads.some((x) => ["same", "after"].includes(relation(x.h, n.h))),
          );
        refresh();
        return out;
      },
      // A saved report whose history the study can't tell, as a state of it was in a draft only: told in the draft.
      gone() {
        noteEdit();
        const metadata = host.currentMetadata();
        const raw = lineage(metadata, null);
        const { heads } = lineage(metadata);
        take(heads);
        const inForce = raw.there.map((v) => v.token);
        const notes = [];
        for (const v of heads) {
          const of = v.token === lastOf(h) ? h : v.h;
          const { h: says } = raw.there.find((x) => x.token === v.token);
          if (
            !of
              .slice(0, -1)
              .some((token) => !says.includes(token) && (ledger.hadDraft(ROOT, token) || inForce.includes(token)))
          )
            continue;
          const key = of.join();
          if (!since.has(key)) since.set(key, Date.now());
          notes.push({ h: of, at: since.get(key), saved: true });
        }
        return notes.length ? Versions.fresh({ [ROOT]: notes }, Date.now()) : {};
      },
      settled() {
        noteEdit();
        const heads = headsNow();
        take(heads);
        const there = heads
          .filter((v) => !v.sops.every((sop) => host.mustBuildAgain(sop)))
          .map((v) => ({ root: ROOT, h: v.h }));
        return shown(heads) ? [{ root: ROOT, h }, ...there] : there;
      },
      draft() {
        const f = fields();
        noteEdit(); // a change the tab did not report through changed()
        const base = baseline();
        ledger.inDraft(ROOT, tokenOf(f));
        return {
          ...f,
          base: base ? base.sop : null,
          pdf: pdfOf(),
          changedAt: editedAt,
          hist: h.length ? h : [tokenOf(f)],
        };
      },
      restore(d, { gone: said, clean = false } = {}) {
        if (!isObj(d)) return;
        noteEdit();
        if (typeof d.pdf === "boolean" && typeof view.setPdf === "function") view.setPdf(d.pdf);
        const of = DraftMerge.reportHistory(d);
        // Which of two versions of a measurement the reader meant isn't known any more.
        const versions =
          d.chosen && typeof view.versioned === "function" ? view.versioned(listOf(d.measurementIds).map(String)) : [];
        const ids = d.chosen
          ? listOf(d.measurementIds)
              .map(String)
              .filter((id) => !versions.includes(id))
          : null;
        show({ findings: str(d.findings), impression: str(d.impression), measurementIds: ids }, of);
        asSent = clean ? lastOf(h) : null;
        touched = edited.get(me()) === lastOf(of);
        editedAt = Number.isFinite(d.changedAt) ? d.changedAt : 0;
        ledger.learn(ROOT, of);
        for (const r of listOf(host.ctx().previousReport)) ledger.learn(ROOT, DraftMerge.reportHistory(r));
        ledger.inDraft(ROOT, ...of);
        ledger.open(said);
        unsavedText = true;
        refresh();
      },
      restoreGone(said) {
        for (const r of listOf(host.ctx().previousReport)) ledger.learn(ROOT, DraftMerge.reportHistory(r));
        ledger.open(said);
      },
      hydrate(metadata) {
        sync(metadata);
        refresh();
      },
      // Held for another user: the tab's state line says so (state().held) instead of this user's saved line.
      // Held: the fields show the owner's frozen report, with the measurements she ticked (her default selection
      // resolved when the hold began: her records are read-only now, so the default would be the next user's).
      onHeld(hold) {
        if (hold && hold.draft) {
          const d = hold.draft;
          view.fill({
            findings: str(d.findings),
            impression: str(d.impression),
            measurementIds: listOf(d.measurementIds).map(String),
          });
          lastSig = editSig(); // not an edit
        } else if (hold && hold.ticks && Array.isArray(hold.ticks.ids)) {
          // No copy: the text stays as it is; the ticks are the ones frozen when the hold began.
          try {
            const f = fields();
            view.fill({ findings: f.findings, impression: f.impression, measurementIds: hold.ticks.ids.map(String) });
            lastSig = editSig();
          } catch (error) {
            if (root.console) root.console.warn("[save] the held report's ticks could not be shown:", error);
          }
        }
        refresh();
      },
      onChanged: noteEdit,
      // The ticks as resolved now (the default selection included): frozen by a hold that has no copy of the report.
      heldTicks() {
        const f = fields();
        return { ids: (f.measurementIds || []).map(String), chosen: !!f.chosen };
      },
      // Its owner is back after a hold with no copy: ticks that were her default selection are the default again.
      heldTicksBack(ticks) {
        if (!ticks || ticks.chosen) return;
        try {
          const f = fields();
          view.fill({ findings: f.findings, impression: f.impression, measurementIds: null });
          lastSig = editSig();
        } catch (error) {
          if (root.console) root.console.warn("[save] the report's default ticks could not be restored:", error);
        }
      },
      // The user became known (or changed): their own stored report. Another user's report never fills the fields; the
      // previous user's (kept in their own draft entry) leaves.
      onUser(key, previous) {
        const metadata = host.currentMetadata();
        if (previous) {
          session.clear();
          storedPdf = null;
          unsavedText = false;
          ledger.clear();
          since.clear();
          show(null, []);
        }
        if (!metadata) return; // hydrate() reads it once the study is loaded
        sync(metadata);
        refresh();
      },
    };
  }

  return { create };
});
