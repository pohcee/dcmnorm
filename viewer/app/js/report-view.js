// Shared report renderer: window.SBReportView. Used by the worklist (report dialog), the viewer (Report panel,
// "Reports" and "Priors" tabs) and the patient page (Reports section). One view for both kinds of report
// (docs/diagnostic-reporting.md 9.1): received over HL7 (`origin` missing or "hl7") and authored in SafeBridge
// (`origin: "safebridge"`, #492 / R1-09).
//
// API (docs/hl7-integration.md section 6, contract section 9; docs/diagnostic-reporting.md 13.1):
//   GET /bucket/:id/reports       -> [{reportId, origin?, kind?, signedBy?, status, statusAt, author, observedAt, count, hasPdf,
//                                     versions?: [{n, status?, kind, signedBy}]}]          (both origins, one list)
//   HL7:        GET /hl7/reports/:id          -> {reportId, status, statusAt, author, observedAt, text, hasPdf,
//                                                 versions: [{n, status, text, hasPdf, author, observedAt, receivedAt}]}
//               GET /hl7/reports/:id/pdf?n=   -> application/pdf
//   SafeBridge: GET /reporting/reports/:id/versions/:n          -> the version {n, status, kind, canonical (SBR-1), text, signedBy,
//                                                                  signedAt, hash, signature, cosign, renders} (also accepted
//                                                                  wrapped as {version: {...}})
//               GET /reporting/reports/:id/versions/:n/pdf      -> application/pdf (View PDF, Print)
//               GET /reporting/reports/:id/versions/:n/text     -> text/plain (only when a version has neither text nor canonical)
//               GET /reporting/reports/:id/versions/:n/verify   -> {hash, recomputed, ok}
//               GET /reporting/snapshots/:id                    -> image/png (figures)
//   A SafeBridge report's versions are read one by one (n from the list row's `versions[].n`, else 1..count); a P version
//   is only requested with `report.view_prelim` (8.2), and a version the server refuses is left out.
//   Smart references (10.2) render as chips (and `fig` blocks as thumbnails); a click calls opts.onReference(ref, {reportId,
//   studyUid}) or, by default, opens the viewer on the report's study with `?ref=<reportId>:<refId>` (10.2, the deep link
//   the viewer resolves). A figure's picture opens a lightbox (previous/next figure, "Open in viewer"); its caption has
//   "Open in viewer"; a picture that cannot be loaded shows "Picture not available" and opens the viewer (R2-05).
//
// The pure half (labels, ordering, formatting, canonical layout, print document, bounded concurrency) is plain
// functions, also exported for node tests (test/report-view.test.js). The DOM half builds nodes with
// createElement/textContent only (report text is PHI and untrusted: never innerHTML), and needs the page's utils.js
// (getApiHost, getStoredBearerToken, hasPerm) unless the caller injects fetchers/permissions. The SBR-1 text renderer
// (window.SBReportText, shared-server/reporting/render/text.js) is used when the page loaded it; there is a local
// fallback for everything this view needs.

(function (root) {
  "use strict";

  var STATUS_SHORT = { P: "Prelim", F: "Final", C: "Corrected", X: "Cancelled" };
  var STATUS_LONG = { P: "Preliminary report", F: "Final report", C: "Corrected report", X: "Cancelled report" };
  var STATUS_CLASS = { P: "label-info", F: "label-success", C: "label-warning", X: "label-default" };
  var KIND_LABEL = { prelim: "Preliminary", final: "Final", addendum: "Addendum", cancel: "Cancelled" };
  var KIND_FOR_STATUS = { P: "prelim", F: "final", C: "addendum", X: "cancel" };
  var ORIGIN_LABEL = { safebridge: "SafeBridge", hl7: "RIS (HL7)" };
  var ORIGIN_TITLE = { safebridge: "signed in SafeBridge", hl7: "received from the RIS over HL7" };
  var RENDER_LABEL = { sr: "SR", kos: "Key images", sc: "Figures", pdf: "PDF", oru: "Sent to RIS" };
  var RENDER_TITLE = {
    sr: "Structured report (DICOM SR) in the study",
    kos: "Key object selection of the referenced images in the study",
    sc: "Embedded figures as Secondary Capture images in the study",
    pdf: "Encapsulated PDF in the study",
    oru: "HL7 ORU result message to the RIS",
  };
  var MAX_PROBE = 50;

  var Reading = (function () {
    if (root.SBReading) return root.SBReading;
    try { return require("./reading.js"); } catch (e) { return null; }
  })();
  function reportText() {
    if (root.SBReportText) return root.SBReportText;
    return null;
  }

  function isObj(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
  function str(v) { return v === undefined || v === null ? "" : String(v); }

  function normStatus(s) {
    s = s === undefined || s === null ? "" : String(s).toUpperCase();
    return STATUS_SHORT[s] ? s : "";
  }
  function statusShort(s) {
    return STATUS_SHORT[normStatus(s)] || "";
  }
  // Long label: SBReading's (REPORT_LABELS) when loaded, else the local copy.
  function statusLabel(s) {
    s = normStatus(s);
    return (Reading && Reading.reportLabel(s)) || STATUS_LONG[s] || "";
  }
  function statusClass(s) {
    return STATUS_CLASS[normStatus(s)] || "label-default";
  }
  function kindLabel(kind) {
    return KIND_LABEL[kind] || "";
  }

  // "safebridge" for an authored report, "hl7" for everything else (HL7 documents have no origin).
  function reportOrigin(r) {
    return r && String(r.origin || "").toLowerCase() === "safebridge" ? "safebridge" : "hl7";
  }
  function originLabel(origin) {
    return ORIGIN_LABEL[origin] || "";
  }
  function originTitle(origin) {
    return ORIGIN_TITLE[origin] || "";
  }
  // The origin every report of the org has, from the client config, when only one source is on: "safebridge" (reporting on,
  // HL7 reports off), "hl7" (HL7 reports on, reporting off), "" (both on: the row cannot tell, or neither).
  function originFromConfig(cfg) {
    var sb = reportingOn(cfg);
    var hl7 = !!(cfg && cfg.Hl7 && cfg.Hl7.reports);
    if (sb && !hl7) return "safebridge";
    if (hl7 && !sb) return "hl7";
    return "";
  }
  // Authored reports exist for this org (any mode: an org that switched to `external` keeps its SafeBridge reports readable).
  function reportingOn(cfg) {
    return !!(cfg && cfg.Reporting && cfg.Reporting.enabled);
  }

  function escapeHtml(v) {
    return String(v === undefined || v === null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Worklist badge (already escaped HTML). "" when there is no report. opts.origin adds where it came from to the tooltip.
  function badgeHtml(status, opts) {
    var s = normStatus(status);
    if (!s) return "";
    var origin = opts && opts.origin ? originTitle(opts.origin) : "";
    var title = statusLabel(s) + (origin ? " (" + origin + ")" : "");
    return "<span class='label " + statusClass(s) + " rv-badge' title='" + escapeHtml(title) +
      "'><span class='glyphicon glyphicon-file'></span> " + escapeHtml(STATUS_SHORT[s]) + "</span>";
  }

  function pad(n) { return n < 10 ? "0" + n : String(n); }
  // "2026-10-17 14:05" in local time, or UTC with {utc: true}. "" for missing/invalid dates.
  function formatTime(v, opts) {
    if (v === undefined || v === null || v === "") return "";
    var d = v instanceof Date ? v : new Date(v);
    if (isNaN(d.getTime())) return "";
    var utc = !!(opts && opts.utc);
    var Y = utc ? d.getUTCFullYear() : d.getFullYear();
    var M = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
    var D = utc ? d.getUTCDate() : d.getDate();
    var h = utc ? d.getUTCHours() : d.getHours();
    var m = utc ? d.getUTCMinutes() : d.getMinutes();
    return Y + "-" + pad(M) + "-" + pad(D) + " " + pad(h) + ":" + pad(m);
  }
  // DICOM DA "20250101" -> "2025-01-01"; anything else as given.
  function formatDicomDate(da) {
    var m = /^(\d{4})(\d{2})(\d{2})$/.exec(str(da).trim());
    return m ? m[1] + "-" + m[2] + "-" + m[3] : str(da);
  }

  function timeOf(v) {
    var t = v ? new Date(v).getTime() : NaN;
    return isNaN(t) ? 0 : t;
  }

  // List rows newest first (statusAt, then observedAt).
  function sortReports(list) {
    return (Array.isArray(list) ? list : []).slice().sort(function (a, b) {
      return (timeOf(b.statusAt) || timeOf(b.observedAt)) - (timeOf(a.statusAt) || timeOf(a.observedAt));
    });
  }

  // The status a study's reports add up to: the newest report's.
  function latestStatus(list) {
    var s = sortReports(list)[0];
    return s ? normStatus(s.status) : "";
  }

  // "Jane Lee, MD" from a version's signedBy {name, credentials, user}.
  function signerName(by) {
    if (!isObj(by)) return typeof by === "string" ? by : "";
    var name = str(by.name).trim();
    var cred = str(by.credentials).trim();
    if (name && cred && name.slice(-cred.length) !== cred) name += ", " + cred;
    return name || cred || str(by.user);
  }

  // Versions newest first with display fields; text is only read for the selected one.
  function versionRows(report) {
    var vs = report && Array.isArray(report.versions) ? report.versions.slice() : [];
    vs.sort(function (a, b) { return (Number(b.n) || 0) - (Number(a.n) || 0); });
    return vs.map(function (v, i) {
      return {
        n: Number(v.n) || 0,
        status: normStatus(v.status),
        kind: v.kind || "",
        label: kindLabel(v.kind) || statusShort(v.status),
        author: v.author || signerName(v.signedBy) || "",
        observedAt: v.observedAt || v.signedAt || null,
        hasPdf: !!(v.hasPdf || v.pdfPath),
        latest: i === 0,
      };
    });
  }

  // The version to show: n when it exists, else the newest. null without versions.
  function pickVersion(report, n) {
    var vs = report && Array.isArray(report.versions) ? report.versions : [];
    if (!vs.length) return null;
    var want = Number(n);
    var found = vs.filter(function (v) { return Number(v.n) === want; })[0];
    if (found) return found;
    return vs.slice().sort(function (a, b) { return (Number(b.n) || 0) - (Number(a.n) || 0); })[0];
  }

  function reportPath(id) {
    return "/hl7/reports/" + encodeURIComponent(id);
  }
  function pdfPath(id, n) {
    return reportPath(id) + "/pdf" + (n !== undefined && n !== null ? "?n=" + encodeURIComponent(n) : "");
  }
  function studyReportsPath(studyId) {
    return "/bucket/" + encodeURIComponent(studyId) + "/reports";
  }
  // SafeBridge report routes (13.1).
  function sbVersionPath(id, n, what) {
    return "/reporting/reports/" + encodeURIComponent(id) + "/versions/" + encodeURIComponent(n) + (what ? "/" + what : "");
  }
  function snapshotPath(id) {
    return "/reporting/snapshots/" + encodeURIComponent(id);
  }
  // Viewer deep link to a smart reference (10.2): the report's study, the reference by report id and reference id.
  function viewerRefUrl(studyUid, reportId, refId) {
    return "viewer.html?studyinstanceuid=" + encodeURIComponent(studyUid || "") + "&ref=" + encodeURIComponent(str(reportId) + ":" + str(refId));
  }

  // One-line header: "Final - Dr X - 2026-10-17 14:05".
  function summaryLine(v, opts) {
    var parts = [statusShort(v && v.status)];
    if (v && v.author) parts.push(v.author);
    var t = formatTime(v && v.observedAt, opts);
    if (t) parts.push(t);
    return parts.filter(Boolean).join(" - ");
  }

  // ---- SafeBridge versions and the canonical form (SBR-1) ------------------------------------------

  // The version route's answer -> what this view reads. `author`/`observedAt` mirror the signer so the HL7 helpers
  // (versionRows, summaryLine) work on both.
  function normalizeSbVersion(raw) {
    var v = isObj(raw) && isObj(raw.version) ? raw.version : raw;
    if (!isObj(v)) return null;
    var status = normStatus(v.status);
    var signer = signerName(v.signedBy) || str(v.author);
    var at = v.signedAt || v.observedAt || null;
    return {
      n: Number(v.n) || 0,
      status: status,
      kind: v.kind || KIND_FOR_STATUS[status] || "",
      signedBy: isObj(v.signedBy) ? v.signedBy : null,
      signer: signer,
      signedAt: at,
      author: signer,
      observedAt: at,
      hash: str(v.hash),
      text: str(v.text),
      canonical: isObj(v.canonical) ? v.canonical : null,
      renders: isObj(v.renders) ? v.renders : {},
      cosign: isObj(v.cosign) ? v.cosign : null,
      reason: status === "X" ? str(v.reason) : "",
    };
  }

  // The version numbers to read for a SafeBridge list row: its versions[].n, else 1..count, else [] (probe).
  // Versions whose status is known to be P are left out without `report.view_prelim`.
  function sbVersionNumbers(summary, canViewPrelim) {
    var s = summary || {};
    if (Array.isArray(s.versions) && s.versions.length) {
      return s.versions
        .filter(function (v) { return v && Number(v.n) > 0 && (canViewPrelim || normStatus(v.status) !== "P"); })
        .map(function (v) { return Number(v.n); });
    }
    var count = Number(s.count);
    var out = [];
    for (var n = 1; Number.isInteger(count) && n <= Math.min(count, MAX_PROBE); n++) out.push(n);
    return out;
  }

  // Short hash for display: "sha256:1a2b3c4d5e6f".
  function shortHash(hash) {
    var h = str(hash);
    var m = /^(sha256:)?([0-9a-f]+)$/i.exec(h);
    if (!m) return h;
    return (m[1] || "") + m[2].slice(0, 12);
  }

  // "Stored in study" badges from a version's renders (9.1): [{key, label, state, title}]. state is stored | queued |
  // failed (anything else reads as queued; oru acked = stored, nacked = failed).
  function renderBadges(renders) {
    var r = isObj(renders) ? renders : {};
    var out = [];
    function state(x) {
      var s = str(x && x.state).toLowerCase();
      if (s === "stored" || s === "acked") return "stored";
      if (s === "failed" || s === "nacked") return "failed";
      return "queued";
    }
    ["sr", "kos", "pdf"].forEach(function (k) {
      if (isObj(r[k])) out.push({ key: k, label: RENDER_LABEL[k], state: state(r[k]), title: RENDER_TITLE[k] });
    });
    if (Array.isArray(r.sc) && r.sc.length) {
      // An entry with a state is that state (R2-03 writes the SOP UID when it queues); one without counts by its SOP UID.
      var scState = function (x) { return x && x.state ? state(x) : x && x.sopInstanceUid ? "stored" : "queued"; };
      var scStates = r.sc.map(scState);
      var scAll = scStates.indexOf("failed") >= 0 ? "failed" : scStates.every(function (x) { return x === "stored"; }) ? "stored" : "queued";
      out.push({ key: "sc", label: RENDER_LABEL.sc + " (" + r.sc.length + ")", state: scAll, title: RENDER_TITLE.sc });
    }
    if (Array.isArray(r.oru) && r.oru.length) {
      var states = r.oru.map(state);
      var st = states.indexOf("failed") >= 0 ? "failed" : states.every(function (x) { return x === "stored"; }) ? "stored" : "queued";
      out.push({ key: "oru", label: RENDER_LABEL.oru, state: st, title: RENDER_TITLE.oru });
    }
    return out;
  }

  var KIND_NOUN = { instance: "image", frame: "image", series: "series", kos: "key images", snapshot: "figure", prior: "prior study", measurement: "measurement", roi: "region" };
  // Chip text for a smart reference: its label, else the measurement value, else what it points at.
  function referenceLabel(ref) {
    if (!isObj(ref)) return "";
    var label = str(ref.label).trim();
    if (label) return label;
    var m = ref.measurement;
    if (isObj(m) && (typeof m.value === "number" || typeof m.valueMm === "number")) {
      var val = typeof m.value === "number" ? m.value : m.valueMm;
      return val + " " + (m.unit || "mm");
    }
    var parts = [];
    if (Number.isInteger(ref.seriesNumber)) parts.push("series " + ref.seriesNumber);
    if (Number.isInteger(ref.instanceNumber)) parts.push("image " + ref.instanceNumber);
    return parts.join(", ") || KIND_NOUN[ref.kind] || "reference";
  }
  // Tooltip for a chip: the text renderer's form ("[Fig. 1: series 4, image 23]") when loaded, plus where a click goes.
  function referenceTitle(ref) {
    var T = reportText();
    var text = T && T.renderReferenceText ? T.renderReferenceText(ref) : referenceLabel(ref);
    var prior = isObj(ref) && ref.kind === "prior" ? " (prior study)" : "";
    return str(text).replace(/^\[|\]$/g, "") + prior + " - open in the viewer";
  }

  // Runs -> [{text} | {ref}]; a field shows its value (an empty field shows nothing).
  function runParts(runs) {
    var out = [];
    (Array.isArray(runs) ? runs : []).forEach(function (run) {
      if (!isObj(run)) return;
      if (typeof run.s === "string") out.push({ text: run.s });
      else if (isObj(run.ref)) out.push({ ref: run.ref });
      else if (isObj(run.field) && str(run.field.value)) out.push({ text: str(run.field.value) });
    });
    return out;
  }
  function partsVisible(parts) {
    return parts.some(function (p) { return p.ref || p.text.trim(); });
  }

  // Blocks -> display blocks with empty ones dropped: {t: "p", parts} | {t: "list", ordered, items: [parts]} |
  // {t: "table", rows: [[parts]]} | {t: "fig", ref, caption, width}.
  function layoutBlocks(blocks) {
    var out = [];
    (Array.isArray(blocks) ? blocks : []).forEach(function (b) {
      if (!isObj(b)) return;
      if (b.t === "p") {
        var parts = runParts(b.runs);
        if (partsVisible(parts)) out.push({ t: "p", parts: parts });
      } else if (b.t === "list") {
        var items = (Array.isArray(b.items) ? b.items : []).map(runParts).filter(partsVisible);
        if (items.length) out.push({ t: "list", ordered: !!b.ordered, items: items });
      } else if (b.t === "table") {
        var rows = (Array.isArray(b.rows) ? b.rows : []).map(function (row) {
          return (Array.isArray(row) ? row : []).map(runParts);
        }).filter(function (row) { return row.some(partsVisible); });
        if (rows.length) out.push({ t: "table", rows: rows });
      } else if (b.t === "fig" && isObj(b.ref)) {
        out.push({ t: "fig", ref: b.ref, caption: str(b.caption), width: b.width === "full" ? "full" : "half" });
      }
    });
    return out;
  }

  var SIGNATURE_PREFIX = {
    prelim: "Preliminary report signed by",
    final: "Electronically signed by",
    addendum: "Addendum electronically signed by",
    cancel: "Report cancelled by",
  };
  // One signature line; the shared text renderer's wording when loaded (formatTime = this view's local time).
  function signatureText(sig, opts) {
    if (!isObj(sig)) return "";
    var fmt = function (iso) { return formatTime(iso, opts) || str(iso); };
    var T = reportText();
    if (T && T.signatureLine) return T.signatureLine(sig, { formatTime: fmt });
    var by = isObj(sig.by) ? sig.by : {};
    var line = (SIGNATURE_PREFIX[sig.kind] || "Signed by") + " " + (signerName(by) || str(by.user));
    if (str(by.npi).trim()) line += " (NPI " + str(by.npi).trim() + ")";
    if (sig.at) line += " on " + fmt(sig.at);
    return line;
  }

  // The canonical form laid out for reading, in the text renderer's order (10.5): non-empty sections, the body's signature
  // lines (prelim/final), each addendum with its head and signature, then any other signature (a cancel).
  // -> {sections: [{id, title, blocks}], signatures: [line], addenda: [{n, head, blocks, signature}], trailing: [line], critical}
  function canonicalLayout(canonical, opts) {
    var c = isObj(canonical) ? canonical : {};
    var sections = [];
    (Array.isArray(c.sections) ? c.sections : []).forEach(function (sec) {
      if (!isObj(sec)) return;
      var blocks = layoutBlocks(sec.blocks);
      if (blocks.length) sections.push({ id: str(sec.id), title: str(sec.title), blocks: blocks });
    });
    var sigs = (Array.isArray(c.signatures) ? c.signatures : []).filter(isObj);
    var addenda = (Array.isArray(c.addenda) ? c.addenda : []).filter(isObj);
    var addendumNs = addenda.map(function (a) { return a.n; }).filter(function (n) { return n !== undefined && n !== null; });
    var unmatched = sigs.filter(function (s) { return addendumNs.indexOf(s.n) < 0; });
    var body = unmatched.filter(function (s) { return s.kind === "prelim" || s.kind === "final"; });
    var later = unmatched.filter(function (s) { return body.indexOf(s) < 0; });
    return {
      sections: sections,
      signatures: body.map(function (s) { return signatureText(s, opts); }),
      addenda: addenda.map(function (a) {
        var sig = sigs.filter(function (s) { return a.n !== undefined && a.n !== null && s.n === a.n; })[0] || null;
        var who = [signerName(a.by) || (sig ? signerName(sig.by) : ""), formatTime(a.at || (sig && sig.at), opts)].filter(Boolean);
        return {
          n: a.n,
          head: "ADDENDUM" + (who.length ? " (" + who.join(", ") + ")" : ""),
          blocks: layoutBlocks(a.blocks),
          signature: sig ? signatureText(sig, opts) : "",
        };
      }),
      trailing: later.map(function (s) { return signatureText(s, opts); }),
      critical: isObj(c.critical) && c.critical.flag ? c.critical : null,
    };
  }

  // Plain text of a version for printing / the text fallback: its stored text, else the shared renderer, else the layout.
  function versionPlainText(v, opts) {
    if (!v) return "";
    if (v.text) return v.text;
    if (!v.canonical) return "";
    var T = reportText();
    if (T && T.renderText) return T.renderText(v.canonical, { formatTime: function (iso) { return formatTime(iso, opts) || str(iso); } });
    var L = canonicalLayout(v.canonical, opts);
    function partsText(parts) {
      return parts.map(function (p) { return p.ref ? "[" + referenceLabel(p.ref) + "]" : p.text; }).join("");
    }
    function blocksText(blocks) {
      var lines = [];
      blocks.forEach(function (b) {
        if (b.t === "p") lines.push(partsText(b.parts));
        else if (b.t === "list") b.items.forEach(function (it, i) { lines.push((b.ordered ? i + 1 + ". " : "- ") + partsText(it)); });
        else if (b.t === "table") b.rows.forEach(function (r) { lines.push(r.map(partsText).join(" | ")); });
        else if (b.t === "fig") lines.push("[" + referenceLabel(b.ref) + "]" + (b.caption ? " " + b.caption : ""));
      });
      return lines.join("\n");
    }
    var parts = L.sections.map(function (s) { return s.title.toUpperCase() + "\n" + blocksText(s.blocks); });
    if (L.signatures.length) parts.push(L.signatures.join("\n"));
    L.addenda.forEach(function (a) { parts.push([a.head, blocksText(a.blocks), a.signature].filter(Boolean).join("\n")); });
    if (L.trailing.length) parts.push(L.trailing.join("\n"));
    return parts.join("\n\n");
  }

  // A self-contained print document for the report text (every dynamic value escaped).
  function printDocument(report, version) {
    var v = version || {};
    var title = "Report" + (v.status ? " - " + statusShort(v.status) : "");
    var meta = [statusLabel(v.status || (report && report.status)), v.author ? "Author: " + v.author : "",
      formatTime(v.observedAt) ? (reportOrigin(report) === "safebridge" ? "Signed: " : "Observed: ") + formatTime(v.observedAt) : "",
      v.hash ? "Hash: " + v.hash : ""].filter(Boolean);
    return "<!doctype html><html><head><meta charset='utf-8'><title>" + escapeHtml(title) + "</title>" +
      "<style>body{font-family:Arial,Helvetica,sans-serif;margin:24px;color:#000}h1{font-size:18px}" +
      ".meta{color:#444;font-size:12px;margin-bottom:12px}pre{white-space:pre-wrap;word-wrap:break-word;font:13px/1.4 monospace}" +
      "@media print{body{margin:0}}</style></head><body><h1>" + escapeHtml(title) + "</h1><div class='meta'>" +
      escapeHtml(meta.join(" | ")) + "</div><pre>" + escapeHtml(v.text || versionPlainText(v)) + "</pre></body></html>";
  }

  // Runs fn(item, index) over items with at most `limit` in flight; resolves to the results in
  // order. A rejection becomes {error} in that slot so one study does not hide the others.
  function mapLimit(items, limit, fn) {
    var results = new Array(items.length);
    var next = 0;
    function worker() {
      if (next >= items.length) return Promise.resolve();
      var i = next++;
      return Promise.resolve()
        .then(function () { return fn(items[i], i); })
        .then(function (r) { results[i] = r; }, function (e) { results[i] = { error: e }; })
        .then(worker);
    }
    var n = Math.max(1, Math.min(limit || 1, items.length || 1));
    var workers = [];
    for (var k = 0; k < n; k++) workers.push(worker());
    return Promise.all(workers).then(function () { return results; });
  }

  // Prior studies for the Priors tab: the related-study list without the current study, newest first.
  // Accepts the viewer's related-study rows ({studyInstanceUID, studyDate, studyDescription, modalities}).
  function priorStudies(related, currentUid) {
    return (Array.isArray(related) ? related : [])
      .filter(function (s) { return s && s.studyInstanceUID && s.studyInstanceUID !== currentUid; })
      .slice()
      .sort(function (a, b) {
        var da = str(a.studyDate) + str(a.studyTime);
        var db = str(b.studyDate) + str(b.studyTime);
        return da < db ? 1 : da > db ? -1 : 0;
      });
  }

  // The patient page's rows ([{study, report}]) by study: studies newest first (dateOf(study) -> sortable string, e.g.
  // "20261101"), a study's reports newest first; `first` marks the first row of each study (it carries the study cells).
  function groupByStudy(rows, dateOf, keyOf) {
    var key = keyOf || function (s) { return s; };
    var groups = [];
    var byKey = new Map();
    (Array.isArray(rows) ? rows : []).forEach(function (r) {
      var k = key(r.study);
      var g = byKey.get(k);
      if (!g) {
        g = { study: r.study, date: str(dateOf ? dateOf(r.study) : ""), reports: [] };
        byKey.set(k, g);
        groups.push(g);
      }
      g.reports.push(r.report);
    });
    groups.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    var out = [];
    groups.forEach(function (g) {
      sortReports(g.reports).forEach(function (rep, i) { out.push({ study: g.study, report: rep, first: i === 0, count: g.reports.length }); });
    });
    return out;
  }

  // GET /reporting/my/drafts (an array, or {drafts: [...]}) -> display rows newest first, without rows lacking a study:
  // [{studyUid, reportId, patient, description, accession, updated, updatedAt}]. Tolerates the draft fields at the top
  // level or under `draft`/`study`.
  function draftRows(res, opts) {
    var list = Array.isArray(res) ? res : res && Array.isArray(res.drafts) ? res.drafts : [];
    return list
      .filter(isObj)
      .map(function (d) {
        var study = isObj(d.study) ? d.study : {};
        var draft = isObj(d.draft) ? d.draft : {};
        var patient = isObj(d.patient) ? d.patient : isObj(study.patient) ? study.patient : {};
        var proc = isObj(d.procedure) ? d.procedure : {};
        var updatedAt = d.updatedAt || draft.updatedAt || null;
        return {
          studyUid: str(d.studyUid || study.uid),
          reportId: str(d.reportId || d._id),
          patient: str(d.patientName || patient.name).replace(/\^+/g, " ").trim(),
          description: str(d.description || proc.text || study.description),
          accession: str(d.accession || study.accession),
          updated: formatTime(updatedAt, opts),
          updatedAt: updatedAt,
        };
      })
      .filter(function (r) { return r.studyUid; })
      .sort(function (a, b) { return timeOf(b.updatedAt) - timeOf(a.updatedAt); });
  }

  // `report.view_prelim` (8.2) from opts, else the page's hasPerm on window.clientConfig, else allowed (the server decides).
  function canViewPrelim(opts) {
    if (opts && typeof opts.canViewPrelim === "boolean") return opts.canViewPrelim;
    if (typeof root.hasPerm === "function" && root.clientConfig) return !!root.hasPerm("report.view_prelim", root.clientConfig);
    return true;
  }

  // Reads a SafeBridge report's versions. Resolves to {reportId, origin, status, versions: [normalized]} (versions the
  // caller may not see, or the server refused, are left out).
  function loadSbReport(reportId, summary, fetchers, opts) {
    var f = fetchers;
    var prelimOk = canViewPrelim(opts);
    var ns = sbVersionNumbers(summary, prelimOk);
    function keep(v) { return v && v.n > 0 && (prelimOk || v.status !== "P"); }
    function done(vs) {
      return { reportId: reportId, origin: "safebridge", status: summary && summary.status, versions: vs.filter(keep) };
    }
    if (ns.length) {
      return mapLimit(ns, 3, function (n) { return f.json(sbVersionPath(reportId, n)); }).then(function (res) {
        var vs = res.filter(function (r) { return r && !r.error; }).map(normalizeSbVersion);
        if (!vs.length && res.length && res[0] && res[0].error && res[0].error.status !== 403 && res[0].error.status !== 404) throw res[0].error;
        return done(vs);
      });
    }
    // No count in the row: read 1, 2, ... until the server says there is no such version.
    var out = [];
    function step(n) {
      if (n > MAX_PROBE) return Promise.resolve(done(out));
      return f.json(sbVersionPath(reportId, n)).then(function (raw) {
        var v = normalizeSbVersion(raw);
        if (v) out.push(v);
        return step(n + 1);
      }, function (e) {
        if (n === 1 && e && e.status !== 404 && e.status !== 403) throw e;
        return done(out);
      });
    }
    return step(1);
  }

  // ---- DOM half --------------------------------------------------------------------------------

  function defaultFetchers() {
    function headers() {
      var t = typeof root.getStoredBearerToken === "function" ? root.getStoredBearerToken() : null;
      var h = {};
      if (t) h.Authorization = "Bearer " + (typeof t === "string" ? t : t.token || t);
      return h;
    }
    function get(path) {
      return fetch(root.getApiHost() + path, { headers: headers(), cache: "no-store" }).then(function (r) {
        if (!r.ok) {
          var err = new Error(r.status === 404 ? "Report not found" : "Request failed (" + r.status + ")");
          err.status = r.status;
          throw err;
        }
        return r;
      });
    }
    return {
      json: function (path) { return get(path).then(function (r) { return r.json(); }); },
      blob: function (path) { return get(path).then(function (r) { return r.blob(); }); },
      text: function (path) { return get(path).then(function (r) { return r.text(); }); },
    };
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  // Fetches the study's report list. Resolves to a sorted array ([] on 404).
  function loadStudyReports(studyId, fetchers) {
    var f = fetchers || defaultFetchers();
    return f.json(studyReportsPath(studyId)).then(sortReports, function (e) {
      if (e && e.status === 404) return [];
      throw e;
    });
  }

  // Default click on a reference: open the viewer on the report's study with ?ref= (new tab).
  function openReferenceInViewer(ref, ctx) {
    var url = viewerRefUrl(ctx.studyUid, ctx.reportId, ref.id);
    if (typeof window !== "undefined" && window.open) window.open(url, "_blank");
  }

  // Renders one report (by id) into `container`. opts: {fetchers, utc, summary (the list row: origin, count, versions),
  // onReference(ref, {reportId, studyUid}), studyUid, showOrigin, canViewPrelim, pdf (false hides SafeBridge PDF view)}.
  // Returns {destroy(), reload()}. Blob URLs (PDF views, figures) are revoked when the version changes or on destroy.
  function render(container, reportId, opts) {
    opts = opts || {};
    var f = opts.fetchers || defaultFetchers();
    var summary = opts.summary || null;
    var origin = reportOrigin(summary || opts);
    var state = { report: null, n: null, mode: "text", urls: [], destroyed: false, showHash: false, verify: null, figs: [], lightbox: null };
    var body = el("div", "rv-root" + (origin === "safebridge" ? " rv-sb" : ""));
    container.textContent = "";
    container.appendChild(body);

    function revoke() {
      state.urls.forEach(function (u) { if (root.URL && URL.revokeObjectURL) URL.revokeObjectURL(u); });
      state.urls = [];
    }
    function objectUrl(blob) {
      var u = URL.createObjectURL(blob);
      state.urls.push(u);
      return u;
    }
    function message(text, cls) {
      body.textContent = "";
      body.appendChild(el("div", cls || "rv-msg text-muted", text));
    }
    function toolBtn(tools, label, on, active) {
      var b = el("button", "btn btn-default" + (active ? " active" : ""), label);
      b.type = "button";
      b.addEventListener("click", on);
      tools.appendChild(b);
      return b;
    }
    function versionList(report, v) {
      var vrows = versionRows(report);
      if (vrows.length <= 1) return;
      var list = el("ul", "rv-versions list-inline");
      vrows.forEach(function (r) {
        var li = el("li");
        var a = el("a", "rv-version" + (r.n === v.n ? " active" : ""), "v" + r.n + " " + r.label + (r.latest ? " (latest)" : ""));
        a.href = "#";
        a.title = [r.author, formatTime(r.observedAt, opts)].filter(Boolean).join(" - ");
        a.addEventListener("click", function (e) {
          e.preventDefault();
          state.n = r.n;
          state.verify = null;
          draw();
        });
        li.appendChild(a);
        list.appendChild(li);
      });
      body.appendChild(list);
    }
    function showPdf(path, want) {
      var holder = el("div", "rv-pdf");
      holder.appendChild(el("div", "rv-msg text-muted", "Loading PDF..."));
      body.appendChild(holder);
      f.blob(path).then(function (blob) {
        if (state.destroyed || state.n !== want || state.mode !== "pdf") return;
        var frame = el("iframe", "rv-frame");
        frame.setAttribute("title", "Report PDF");
        frame.src = objectUrl(blob);
        holder.textContent = "";
        holder.appendChild(frame);
      }, function (e) {
        holder.textContent = "";
        holder.appendChild(el("div", "rv-msg text-danger", (e && e.message) || "Could not load the PDF."));
      });
    }
    function printPdf(path, fallback) {
      f.blob(path).then(function (blob) {
        var u = URL.createObjectURL(blob);
        var w = window.open(u, "_blank");
        if (w) w.addEventListener("load", function () { try { w.print(); } catch (e) { /* user prints manually */ } });
        setTimeout(function () { URL.revokeObjectURL(u); }, 5 * 60 * 1000);
      }, function () { if (fallback) fallback(); });
    }
    function printText(report, v) {
      var w = window.open("", "_blank");
      if (!w) return;
      w.document.open();
      w.document.write(printDocument(report, v));
      w.document.close();
      w.focus();
      w.print();
    }

    // ---- HL7 (unchanged behaviour) ----
    function drawHl7(report, v) {
      var head = el("div", "rv-head");
      head.appendChild(el("span", "label rv-badge " + statusClass(v.status), statusShort(v.status)));
      if (opts.showOrigin) head.appendChild(el("span", "label label-default rv-origin rv-origin-hl7", originLabel("hl7")));
      head.appendChild(el("span", "rv-meta", summaryLine({ author: v.author, observedAt: v.observedAt }, opts)));
      body.appendChild(head);

      var tools = el("div", "rv-tools btn-group btn-group-xs");
      var hasPdf = !!(v.hasPdf || v.pdfPath);
      if (hasPdf) {
        toolBtn(tools, "Text", function () { state.mode = "text"; draw(); }, state.mode === "text");
        toolBtn(tools, "PDF", function () { state.mode = "pdf"; draw(); }, state.mode === "pdf");
      } else {
        state.mode = "text";
      }
      toolBtn(tools, "Print", function () {
        // PDF-only version: print the PDF document itself.
        if (!v.text && hasPdf) printPdf(pdfPath(report.reportId || reportId, v.n));
        else printText(report, v);
      });
      body.appendChild(tools);
      versionList(report, v);
      if (state.mode === "pdf") showPdf(pdfPath(report.reportId || reportId, v.n), v.n);
      // textContent + white-space: pre-wrap (css) keeps the report's line breaks.
      else body.appendChild(el("div", "rv-text", v.text || ""));
    }

    // ---- SafeBridge ----
    function refContext(v) {
      var c = v && v.canonical;
      return { reportId: reportId, studyUid: (c && isObj(c.study) && c.study.uid) || opts.studyUid || "" };
    }
    function onRef(ref, v) {
      var ctx = refContext(v);
      if (typeof opts.onReference === "function") opts.onReference(ref, ctx);
      else openReferenceInViewer(ref, ctx);
    }
    function refChip(ref, v) {
      var b = el("button", "rv-ref rv-ref-" + str(ref.kind || "instance"), referenceLabel(ref));
      b.type = "button";
      b.title = referenceTitle(ref);
      if (ref.id !== undefined) b.setAttribute("data-ref-id", str(ref.id));
      b.addEventListener("click", function (e) { e.preventDefault(); onRef(ref, v); });
      return b;
    }
    function partsNode(tag, cls, parts, v) {
      var n = el(tag, cls);
      parts.forEach(function (p) {
        if (p.ref) n.appendChild(refChip(p.ref, v));
        else n.appendChild(document.createTextNode(p.text));
      });
      return n;
    }
    // A figure (R2-05): the picture opens the lightbox (larger, caption, previous/next figure, "Open in viewer"); the
    // caption's "Open in viewer" goes straight to the reference. A picture that cannot be loaded says so, and its click
    // opens the viewer instead.
    function figNode(b, v) {
      var fig = el("figure", "rv-fig rv-fig-" + b.width);
      var btn = el("button", "rv-fig-open");
      btn.type = "button";
      var label = referenceLabel(b.ref);
      if (b.ref.id !== undefined) btn.setAttribute("data-ref-id", str(b.ref.id));
      var snap = isObj(b.ref.snapshot) ? b.ref.snapshot : null;
      var entry = { b: b, v: v, url: null, failed: !(snap && snap.id) };
      state.figs.push(entry);
      btn.addEventListener("click", function () {
        if (entry.failed) onRef(b.ref, v);
        else openLightbox(entry);
      });
      if (snap && snap.id) {
        btn.title = "Enlarge " + label;
        btn.setAttribute("aria-label", "Enlarge " + label + (b.caption ? ": " + b.caption : ""));
        var img = el("img", "rv-fig-img");
        img.alt = label + (b.caption ? ": " + b.caption : "");
        if (snap.width && snap.height) img.style.aspectRatio = snap.width + " / " + snap.height;
        btn.appendChild(img);
        var want = state.n;
        f.blob(snapshotPath(snap.id)).then(function (blob) {
          if (state.destroyed || state.n !== want) return;
          entry.url = objectUrl(blob);
          img.src = entry.url;
        }, function () {
          entry.failed = true;
          fig.classList.add("rv-fig-is-missing");
          btn.title = referenceTitle(b.ref);
          btn.setAttribute("aria-label", label + ": picture not available, open in the viewer");
          img.replaceWith(el("span", "rv-fig-missing text-muted", "Picture not available"));
        });
      } else {
        fig.classList.add("rv-fig-is-missing");
        btn.title = referenceTitle(b.ref);
        btn.setAttribute("aria-label", label + ": open in the viewer");
        btn.appendChild(el("span", "rv-fig-missing text-muted", label));
      }
      fig.appendChild(btn);
      var cap = el("figcaption", "rv-fig-caption");
      cap.appendChild(el("strong", "", label));
      if (b.caption) cap.appendChild(document.createTextNode(" " + b.caption));
      var go = el("button", "btn btn-link btn-xs rv-fig-viewer", "Open in viewer");
      go.type = "button";
      go.title = referenceTitle(b.ref);
      go.setAttribute("aria-label", "Open " + label + " in the viewer");
      go.addEventListener("click", function () { onRef(b.ref, v); });
      cap.appendChild(document.createTextNode(" "));
      cap.appendChild(go);
      fig.appendChild(cap);
      return fig;
    }

    // Lightbox over the page: one figure at a time, arrows/Previous/Next through the version's figures, Esc closes.
    function openLightbox(entry) {
      closeLightbox();
      var list = state.figs.filter(function (x) { return !x.failed; });
      var i = list.indexOf(entry);
      if (i < 0) return;
      // The container's document (the editor's Priors tab may sit in the report window while this script runs in the viewer).
      var D = container.ownerDocument || document;
      var prevFocus = D.activeElement;
      var box = el("div", "rv-lightbox");
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");
      var titleId = "rv-lb-" + Math.random().toString(36).slice(2, 8);
      box.setAttribute("aria-labelledby", titleId);
      var inner = el("div", "rv-lightbox-inner");
      var img = el("img", "rv-lightbox-img");
      var cap = el("div", "rv-lightbox-caption");
      cap.id = titleId;
      var bar = el("div", "rv-lightbox-bar");
      var mk = function (text, aria, on) {
        var b = el("button", "btn btn-default btn-sm", text);
        b.type = "button";
        if (aria) b.setAttribute("aria-label", aria);
        b.addEventListener("click", on);
        bar.appendChild(b);
        return b;
      };
      var prev = mk("Previous", "Previous figure", function () { show(i - 1); });
      var next = mk("Next", "Next figure", function () { show(i + 1); });
      var open = mk("Open in viewer", null, function () { var e = list[i]; closeLightbox(); onRef(e.b.ref, e.v); });
      var close = mk("Close", "Close the enlarged figure", function () { closeLightbox(); });
      function show(k) {
        if (k < 0 || k >= list.length) return;
        i = k;
        var e = list[i];
        var label = referenceLabel(e.b.ref);
        img.alt = label + (e.b.caption ? ": " + e.b.caption : "");
        img.src = e.url || "";
        cap.textContent = "";
        cap.appendChild(el("strong", "", label));
        if (e.b.caption) cap.appendChild(document.createTextNode(" " + e.b.caption));
        if (list.length > 1) cap.appendChild(el("span", "rv-lightbox-count text-muted", " (" + (i + 1) + " of " + list.length + ")"));
        prev.disabled = i === 0;
        next.disabled = i === list.length - 1;
        prev.style.display = next.style.display = list.length > 1 ? "" : "none";
        open.setAttribute("aria-label", "Open " + label + " in the viewer");
      }
      inner.appendChild(img);
      inner.appendChild(cap);
      inner.appendChild(bar);
      box.appendChild(inner);
      box.addEventListener("click", function (e) { if (e.target === box) closeLightbox(); });
      box.addEventListener("keydown", function (e) {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeLightbox(); }
        else if (e.key === "ArrowLeft") { e.preventDefault(); show(i - 1); }
        else if (e.key === "ArrowRight") { e.preventDefault(); show(i + 1); }
        else if (e.key === "Tab") {
          var btns = Array.prototype.filter.call(bar.querySelectorAll("button"), function (b) { return !b.disabled && b.style.display !== "none"; });
          var at = btns.indexOf(D.activeElement);
          if (e.shiftKey && at <= 0) { e.preventDefault(); btns[btns.length - 1].focus(); }
          else if (!e.shiftKey && at === btns.length - 1) { e.preventDefault(); btns[0].focus(); }
        }
      });
      state.lightbox = { node: box, prevFocus: prevFocus, doc: D };
      D.body.appendChild(box);
      show(i);
      close.focus();
    }
    function closeLightbox() {
      var lb = state.lightbox;
      state.lightbox = null;
      if (!lb) return;
      if (lb.node.parentNode) lb.node.parentNode.removeChild(lb.node);
      if (lb.prevFocus && lb.prevFocus.focus && lb.doc.contains(lb.prevFocus)) lb.prevFocus.focus();
    }
    function blocksInto(host, blocks, v) {
      blocks.forEach(function (b) {
        if (b.t === "p") host.appendChild(partsNode("p", "rv-p", b.parts, v));
        else if (b.t === "list") {
          var list = el(b.ordered ? "ol" : "ul", "rv-list-block");
          b.items.forEach(function (it) { list.appendChild(partsNode("li", "", it, v)); });
          host.appendChild(list);
        } else if (b.t === "table") {
          var t = el("table", "table table-condensed rv-table");
          var tb = el("tbody");
          b.rows.forEach(function (row) {
            var tr = el("tr");
            row.forEach(function (cell) { tr.appendChild(partsNode("td", "", cell, v)); });
            tb.appendChild(tr);
          });
          t.appendChild(tb);
          host.appendChild(t);
        } else if (b.t === "fig") host.appendChild(figNode(b, v));
      });
    }
    function canonicalNode(v) {
      var L = canonicalLayout(v.canonical, opts);
      var doc = el("div", "rv-doc");
      if (L.critical) {
        doc.appendChild(el("div", "alert alert-danger rv-critical", "Critical result" + (L.critical.finding ? ": " + L.critical.finding : "")));
      }
      L.sections.forEach(function (s) {
        var sec = el("section", "rv-section");
        sec.setAttribute("data-section", s.id);
        sec.appendChild(el("h5", "rv-section-title", s.title));
        blocksInto(sec, s.blocks, v);
        doc.appendChild(sec);
      });
      if (L.signatures.length) doc.appendChild(el("div", "rv-signature", L.signatures.join("\n")));
      L.addenda.forEach(function (a) {
        var sec = el("section", "rv-section rv-addendum");
        sec.appendChild(el("h5", "rv-section-title", a.head));
        blocksInto(sec, a.blocks, v);
        if (a.signature) sec.appendChild(el("div", "rv-signature", a.signature));
        doc.appendChild(sec);
      });
      if (L.trailing.length) doc.appendChild(el("div", "rv-signature", L.trailing.join("\n")));
      return doc;
    }
    function hashNode(v) {
      var box = el("div", "rv-hash");
      box.appendChild(el("code", "rv-hash-value", v.hash));
      var vb = el("button", "btn btn-default btn-xs rv-verify", "Verify");
      vb.type = "button";
      box.appendChild(vb);
      var out = el("span", "rv-verify-result");
      box.appendChild(out);
      function showVerify(r) {
        out.textContent = "";
        if (!r) return;
        if (r.pending) out.appendChild(el("span", "text-muted", "Checking..."));
        else if (r.error) out.appendChild(el("span", "text-danger", r.error));
        else if (r.ok) out.appendChild(el("span", "text-success", "Matches the signed version"));
        else out.appendChild(el("span", "text-danger", "Does not match: recomputed " + str(r.recomputed)));
      }
      showVerify(state.verify);
      vb.addEventListener("click", function () {
        var want = v.n;
        state.verify = { pending: true };
        showVerify(state.verify);
        f.json(sbVersionPath(reportId, v.n, "verify")).then(function (r) {
          if (state.destroyed || state.n !== want) return;
          state.verify = { ok: !!(r && r.ok), recomputed: r && r.recomputed };
          showVerify(state.verify);
        }, function (e) {
          if (state.destroyed || state.n !== want) return;
          state.verify = { error: (e && e.message) || "Could not verify" };
          showVerify(state.verify);
        });
      });
      return box;
    }
    function drawSb(report, v) {
      var head = el("div", "rv-head");
      head.appendChild(el("span", "label rv-badge " + statusClass(v.status), kindLabel(v.kind) || statusShort(v.status)));
      var o = el("span", "label label-primary rv-origin rv-origin-sb", originLabel("safebridge"));
      o.title = "Report " + originTitle("safebridge");
      head.appendChild(o);
      var meta = [v.signer ? "Signed by " + v.signer : "", formatTime(v.signedAt, opts)].filter(Boolean).join(" - ");
      head.appendChild(el("span", "rv-meta", meta));
      body.appendChild(head);
      if (v.cosign && v.cosign.prelimBy) {
        body.appendChild(el("div", "rv-meta rv-cosign", "Preliminary by " + signerName(v.cosign.prelimBy) +
          (v.cosign.prelimVersion ? " (v" + v.cosign.prelimVersion + ")" : "") + ", completed by " + (v.signer || "the signer")));
      }
      if (v.status === "X") {
        body.appendChild(el("div", "rv-meta rv-cancelled text-danger", "Cancelled: this report is no longer valid." + (v.reason ? " Reason: " + v.reason : "")));
      }

      var tools = el("div", "rv-tools btn-group btn-group-xs");
      var pdfOk = opts.pdf !== false;
      if (pdfOk) {
        toolBtn(tools, "Report", function () { state.mode = "text"; draw(); }, state.mode !== "pdf");
        toolBtn(tools, "PDF", function () { state.mode = "pdf"; draw(); }, state.mode === "pdf");
      } else {
        state.mode = "text";
      }
      toolBtn(tools, "Print", function () {
        // The PDF (letterhead, figures, signature block) when the server renders one; else the text.
        if (pdfOk) printPdf(sbVersionPath(reportId, v.n, "pdf"), function () { printText(report, v); });
        else printText(report, v);
      });
      if (v.hash) {
        toolBtn(tools, state.showHash ? "Hide hash" : "Hash", function () { state.showHash = !state.showHash; draw(); }, state.showHash)
          .title = "SHA-256 of the signed version (" + shortHash(v.hash) + "...)";
      }
      body.appendChild(tools);

      var badges = renderBadges(v.renders);
      if (badges.length) {
        var row = el("div", "rv-stored");
        row.appendChild(el("span", "rv-stored-label", "Stored in study:"));
        badges.forEach(function (b) {
          var s = el("span", "label rv-store rv-store-" + b.state + (b.state === "stored" ? " label-success" : b.state === "failed" ? " label-danger" : " label-default"),
            b.label + (b.state === "stored" ? "" : b.state === "failed" ? " (failed)" : " (pending)"));
          s.title = b.title;
          s.setAttribute("data-render", b.key);
          row.appendChild(s);
        });
        body.appendChild(row);
      }
      if (state.showHash && v.hash) body.appendChild(hashNode(v));
      versionList(report, v);

      if (state.mode === "pdf") return showPdf(sbVersionPath(reportId, v.n, "pdf"), v.n);
      if (v.canonical) return body.appendChild(canonicalNode(v));
      var textBox = el("div", "rv-text", v.text || "");
      body.appendChild(textBox);
      if (!v.text) {
        var want = v.n;
        textBox.textContent = "Loading...";
        (f.text ? f.text(sbVersionPath(reportId, v.n, "text")) : Promise.reject(new Error("unavailable"))).then(function (t) {
          if (state.destroyed || state.n !== want) return;
          v.text = t;
          textBox.textContent = t;
        }, function () {
          if (!state.destroyed && state.n === want) textBox.textContent = "The text of this version is not available.";
        });
      }
    }

    function draw() {
      if (state.destroyed || !state.report) return;
      revoke();
      closeLightbox();
      state.figs = [];
      var report = state.report;
      var v = pickVersion(report, state.n);
      state.n = v ? v.n : null;
      body.textContent = "";
      if (!v) {
        return message(origin === "safebridge" ? "This report has no version you can view." : "This report has no content.");
      }
      if (origin === "safebridge") drawSb(report, v);
      else drawHl7(report, v);
    }

    function load() {
      message("Loading report...");
      var p = origin === "safebridge"
        ? loadSbReport(reportId, summary, f, opts)
        : f.json(reportPath(reportId));
      return p.then(function (report) {
        if (state.destroyed) return;
        state.report = report;
        state.n = null;
        state.verify = null;
        draw();
      }, function (e) {
        if (!state.destroyed) message((e && e.message) || "Could not load the report.", "rv-msg text-danger");
      });
    }
    load();
    return {
      reload: load,
      destroy: function () { state.destroyed = true; closeLightbox(); revoke(); container.textContent = ""; },
    };
  }

  // Label of one report in a study's list: "Final - 2026-10-17 14:05" (+ " - SafeBridge" for an authored one).
  function listLabel(r, opts) {
    var t = r.statusAt || r.observedAt;
    var label = statusShort(r.status) + (t ? " - " + formatTime(t, opts) : "");
    if (reportOrigin(r) === "safebridge") label += " - " + originLabel("safebridge");
    return label;
  }

  // A compact list of a study's reports; clicking one renders it below. opts as render().
  // `reports` is the (sorted) list from loadStudyReports. Returns {destroy()}.
  function renderStudyReports(container, reports, opts) {
    opts = opts || {};
    container.textContent = "";
    var current = null;
    var sorted = sortReports(reports);
    var mixed = sorted.some(function (r) { return reportOrigin(r) === "safebridge"; });
    var detail = el("div", "rv-detail");
    function show(r) {
      if (current) current.destroy();
      var o = {};
      Object.keys(opts).forEach(function (k) { o[k] = opts[k]; });
      o.summary = r;
      if (o.showOrigin === undefined) o.showOrigin = mixed;
      current = render(detail, r.reportId, o);
    }
    if (sorted.length > 1) {
      var tabs = el("ul", "nav nav-pills nav-stacked rv-list");
      sorted.forEach(function (r, i) {
        var li = el("li", i === 0 ? "active" : "");
        var a = el("a", "", listLabel(r, opts));
        a.href = "#";
        a.addEventListener("click", function (e) {
          e.preventDefault();
          Array.prototype.forEach.call(tabs.children, function (c) { c.className = ""; });
          li.className = "active";
          show(r);
        });
        li.appendChild(a);
        tabs.appendChild(li);
      });
      container.appendChild(tabs);
    }
    container.appendChild(detail);
    if (sorted.length) show(sorted[0]);
    return { destroy: function () { if (current) current.destroy(); container.textContent = ""; } };
  }

  // The Priors tab (design 7.1): the patient's other studies, newest first, each with its report status; a click shows
  // that study's reports below it. `studies` = priorStudies(...) rows. opts as render() (+ fetchers). Returns {destroy()}.
  function renderPriors(container, studies, opts) {
    opts = opts || {};
    var f = opts.fetchers || defaultFetchers();
    var destroyed = false;
    var open = null;
    container.textContent = "";
    var list = studies || [];
    if (!list.length) {
      container.appendChild(el("div", "rv-msg text-muted", "No prior studies found for this patient."));
      return { destroy: function () { destroyed = true; container.textContent = ""; } };
    }
    var ul = el("ul", "list-unstyled rv-priors");
    container.appendChild(ul);
    var rows = list.map(function (s) {
      var li = el("li", "rv-prior");
      var a = el("a", "rv-prior-head");
      a.href = "#";
      a.appendChild(el("span", "rv-prior-date", formatDicomDate(s.studyDate)));
      var mods = Array.isArray(s.modalities) ? s.modalities.join("/") : str(s.modalities);
      a.appendChild(el("span", "rv-prior-desc", [mods, s.studyDescription].filter(Boolean).join(" ") || "(no description)"));
      var st = el("span", "rv-prior-status text-muted", "...");
      a.appendChild(st);
      li.appendChild(a);
      var detail = el("div", "rv-prior-detail");
      li.appendChild(detail);
      ul.appendChild(li);
      return { study: s, li: li, a: a, status: st, detail: detail, reports: null };
    });
    rows.forEach(function (row) {
      row.a.addEventListener("click", function (e) {
        e.preventDefault();
        if (open && open.row === row) {
          open.view.destroy();
          row.li.classList.remove("open");
          open = null;
          return;
        }
        if (open) { open.view.destroy(); open.row.li.classList.remove("open"); open = null; }
        if (!row.reports || !row.reports.length) return;
        row.li.classList.add("open");
        var o = {};
        Object.keys(opts).forEach(function (k) { o[k] = opts[k]; });
        o.studyUid = row.study.studyInstanceUID;
        open = { row: row, view: renderStudyReports(row.detail, row.reports, o) };
      });
    });
    mapLimit(rows, 3, function (row) {
      return loadStudyReports(row.study.studyInstanceUID, f).then(function (reports) {
        if (destroyed) return;
        row.reports = reports;
        row.status.textContent = "";
        if (!reports.length) {
          row.status.appendChild(el("span", "text-muted", "No report"));
          row.a.classList.add("rv-prior-empty");
          return;
        }
        var s = latestStatus(reports);
        var b = el("span", "label rv-badge " + statusClass(s), statusShort(s));
        b.title = statusLabel(s);
        row.status.appendChild(b);
      }, function () {
        if (destroyed) return;
        row.status.textContent = "Unavailable";
      });
    });
    return {
      destroy: function () {
        destroyed = true;
        if (open) open.view.destroy();
        container.textContent = "";
      },
    };
  }

  var api = {
    badgeHtml: badgeHtml,
    statusShort: statusShort,
    statusLabel: statusLabel,
    statusClass: statusClass,
    kindLabel: kindLabel,
    reportOrigin: reportOrigin,
    originLabel: originLabel,
    originTitle: originTitle,
    originFromConfig: originFromConfig,
    reportingOn: reportingOn,
    escapeHtml: escapeHtml,
    formatTime: formatTime,
    formatDicomDate: formatDicomDate,
    sortReports: sortReports,
    latestStatus: latestStatus,
    signerName: signerName,
    versionRows: versionRows,
    pickVersion: pickVersion,
    reportPath: reportPath,
    pdfPath: pdfPath,
    studyReportsPath: studyReportsPath,
    sbVersionPath: sbVersionPath,
    snapshotPath: snapshotPath,
    viewerRefUrl: viewerRefUrl,
    summaryLine: summaryLine,
    normalizeSbVersion: normalizeSbVersion,
    sbVersionNumbers: sbVersionNumbers,
    shortHash: shortHash,
    renderBadges: renderBadges,
    referenceLabel: referenceLabel,
    referenceTitle: referenceTitle,
    canonicalLayout: canonicalLayout,
    signatureText: signatureText,
    versionPlainText: versionPlainText,
    printDocument: printDocument,
    mapLimit: mapLimit,
    priorStudies: priorStudies,
    canViewPrelim: canViewPrelim,
    draftRows: draftRows,
    groupByStudy: groupByStudy,
    listLabel: listLabel,
    loadStudyReports: loadStudyReports,
    loadSbReport: loadSbReport,
    render: render,
    renderStudyReports: renderStudyReports,
    renderPriors: renderPriors,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.SBReportView = api;
})(typeof window !== "undefined" ? window : globalThis);
