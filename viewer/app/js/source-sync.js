// Source sync in the portal (#701, docs/source-sync.md parts 5 and 6): window.SBSourceSync.
//
//   - Versions dialog (#712, #975): the Storage, Size and Changes cells of one version and its expanded
//     detail (file line, per-series rows, the ZIPs holding each series), from the `changes` and `storage`
//     objects GET /bucket/:study/versions returns per version.
//   - Completeness (#713): a study's state against its source PACS - from a QIDO study object's private
//     SAFEBRIDGE elements (00991003 state, 00991004 reason, 00991005 instances at the source) or the
//     `_completeness` of GET /bucket/:study/metadata - and how the worklist row and the viewer's patient bar
//     show it (nothing for complete or never compared).
//
// Pure functions only; HTML is built with this file's own escaping, never from raw values. Plain browser
// global loaded with <script src="../js/source-sync.js">; also `module.exports` for node tests
// (test/source-sync.test.js).

(function (root) {
  "use strict";

  function escapeHtml(v) {
    return String(v === undefined || v === null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function num(v) {
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : 0;
  }

  function plural(n, word) {
    return n + " " + word + (n === 1 ? "" : "s");
  }

  function pad2(n) {
    return (n < 10 ? "0" : "") + n;
  }

  // Local "YYYY-MM-DD HH:mm:ss", the format the dialog's Date column uses.
  function formatDateTime(value) {
    var d = new Date(value);
    if (isNaN(d.getTime())) return "";
    return (
      d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " +
      pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds())
    );
  }

  // ---- Versions: Changes column (#712) ----

  // `versions` is the dialog's whole list, to name a restored generation by its date.
  function restoredLabel(generation, versions) {
    var gen = String(generation);
    var match = (versions || []).filter(function (v) { return v && String(v.generation) === gen; })[0];
    var when = match && match.timeCreated ? formatDateTime(match.timeCreated) : "";
    return "restored from " + (when || "generation " + gen);
  }

  function countParts(c) {
    var parts = [];
    var added = num(c.added);
    var removed = num(c.removed);
    var changed = num(c.changed);
    var newSeries = num(c.newSeries);
    var removedSeries = num(c.removedSeries);
    if (added) parts.push("+" + plural(added, "instance") + (newSeries ? " in " + newSeries + " new series" : ""));
    else if (newSeries) parts.push(newSeries + " new series");
    if (removed) parts.push("-" + plural(removed, "instance") + (removedSeries ? " in " + removedSeries + " removed series" : ""));
    else if (removedSeries) parts.push(removedSeries + " series removed");
    if (changed) parts.push(plural(changed, "instance") + " changed");
    return parts;
  }

  // -> { text, muted, expandable }. Plain text (escape before use in HTML).
  function versionChangesSummary(changes, versions) {
    var c = changes || {};
    if (!c.recorded) return { text: "not recorded", muted: true, expandable: false };
    var expandable = Array.isArray(c.series) && c.series.length > 0;
    if (c.first) return { text: "first recorded version (" + plural(num(c.instances), "instance") + ")", muted: false, expandable: expandable };
    if (c.restoredFrom !== undefined && c.restoredFrom !== null && c.restoredFrom !== "") {
      return { text: restoredLabel(c.restoredFrom, versions), muted: false, expandable: expandable };
    }
    var parts = countParts(c);
    if (c.edited) parts.unshift("metadata edit");
    if (!parts.length) return { text: "no change", muted: true, expandable: expandable };
    return { text: parts.join(", "), muted: false, expandable: expandable };
  }

  // One series of `changes.series` -> display fields (plain text).
  function versionSeriesRow(s) {
    s = s || {};
    var uid = String(s.uid || "");
    var deltas = [];
    if (num(s.added)) deltas.push("+" + num(s.added));
    if (num(s.removed)) deltas.push("-" + num(s.removed));
    if (num(s.changed)) deltas.push(num(s.changed) + " changed");
    var before = Number(s.before) || 0;
    var after = Number(s.after) || 0;
    return {
      modality: String(s.modality || ""),
      description: String(s.description || ""),
      uidTail: uid.length > 8 ? uid.slice(-8) : uid,
      uid: uid,
      counts: before + " → " + after,
      delta: deltas.length ? deltas.join(" ") : "no change",
      unchanged: !deltas.length,
    };
  }

  // The Changes cell's inner HTML. `index` names the detail row (version-series-<index>) the caret toggles.
  // `expandable` (optional, from versionDetailExpandable) decides the caret; without it, the summary's own.
  function versionChangesCellHtml(changes, versions, index, expandable) {
    var s = versionChangesSummary(changes, versions);
    var html = "";
    if (expandable === undefined ? s.expandable : expandable) {
      html +=
        "<button type='button' class='btn btn-link btn-xs version-changes-toggle' aria-expanded='false'" +
        " aria-controls='version-series-" + escapeHtml(index) + "' data-index='" + escapeHtml(index) + "'" +
        " title='Show this version&#39;s details'><span class='glyphicon glyphicon-triangle-right' aria-hidden='true'></span>" +
        "<span class='sr-only'>Show details</span></button>";
    }
    html += "<span class='" + (s.muted ? "text-muted" : "") + "'>" + escapeHtml(s.text) + "</span>";
    return html;
  }

  // The nested table listing a version's series (inside the detail row).
  function versionSeriesTableHtml(changes) {
    var c = changes || {};
    var series = Array.isArray(c.series) ? c.series : [];
    var html = "<table class='table table-condensed version-series-table'><thead><tr>" +
      "<th>Modality</th><th>Series</th><th>Instances</th><th>Change</th></tr></thead><tbody>";
    series.forEach(function (raw) {
      var r = versionSeriesRow(raw);
      html += "<tr><td>" + escapeHtml(r.modality) + "</td>" + seriesDescriptionHtml(r) + "<td>" + escapeHtml(r.counts) +
        "</td><td" + (r.unchanged ? " class='text-muted'" : "") + ">" + escapeHtml(r.delta) + "</td></tr>";
    });
    html += "</tbody></table>";
    if (c.seriesTruncated) html += moreSeriesNote();
    return html;
  }

  function moreSeriesNote() {
    return "<p class='text-muted version-series-more'>More series changed than are listed here.</p>";
  }

  // ---- Versions: one timeline for .tgz and series-ZIP versions (#975) ----

  var STORAGE_LABELS = { series: "Series ZIPs", tgz: "Archive .tgz", addition: ".tgz + ZIPs" };
  var DASH = "<span class='text-muted'>—</span>";

  // 1024-based; B has no decimals, the rest one. "" when unknown.
  function formatBytes(bytes) {
    if (bytes === null || bytes === undefined || !isFinite(Number(bytes))) return "";
    var units = ["B", "KB", "MB", "GB", "TB"];
    var value = Number(bytes);
    var i = 0;
    while (value >= 1024 && i < units.length - 1) {
      value /= 1024;
      i++;
    }
    return value.toFixed(i === 0 ? 0 : 1) + " " + units[i];
  }

  // `storage` is absent when the API couldn't work it out, or from an older api-server.
  function versionKind(version) {
    var v = version || {};
    var kind = v.storage && v.storage.kind;
    if (STORAGE_LABELS[kind] && Object.prototype.hasOwnProperty.call(STORAGE_LABELS, kind)) return kind;
    return v.seriesOnly ? "series" : v.addition ? "addition" : "tgz";
  }

  function versionStorageLabel(version) {
    return STORAGE_LABELS[versionKind(version)];
  }

  function versionSizeCellHtml(version) {
    var v = version || {};
    var html = escapeHtml(formatBytes(v.size)) || DASH;
    var newBytes = v.storage && v.storage.newBytes;
    if (versionKind(v) !== "tgz" && typeof newBytes === "number" && newBytes > 0) {
      html += "<span class='text-muted version-size-new'>+" + escapeHtml(formatBytes(newBytes)) + " new</span>";
    }
    return html;
  }

  // The archive file of a .tgz version, or null. With no `storage`, from the version's own fields, so the
  // MD5 stays reachable now the dialog has no MD5 column.
  function versionFile(v) {
    if (versionKind(v) !== "tgz") return null;
    if (v.storage && v.storage.file) return v.storage.file;
    return v.md5Hash ? { size: v.size, generation: v.generation, md5Hash: v.md5Hash } : null;
  }

  // Whether a version has anything to show when expanded, so whether it gets a caret.
  function versionDetailExpandable(version, versions) {
    var v = version || {};
    var s = v.storage;
    if (versionChangesSummary(v.changes, versions).expandable || versionFile(v)) return true;
    if (!s || s.available === false || versionKind(v) === "tgz") return false;
    return !!s.base || (Array.isArray(s.series) && s.series.length > 0);
  }

  function basename(name) {
    return String(name || "").split("/").pop();
  }

  // Generations are decimal strings beyond double range: only ever handled as text.
  function generationHtml(generation) {
    if (generation === undefined || generation === null || generation === "") return "";
    var gen = String(generation);
    return "<span title='" + escapeHtml(gen) + "'>gen …" + escapeHtml(gen.slice(-4)) + "</span>";
  }

  function md5Html(md5) {
    if (!md5) return "";
    return "<span title='" + escapeHtml(md5) + "'>" + escapeHtml(String(md5).substring(0, 12)) + "…</span>";
  }

  // An object's MD5 cell: "no longer stored" once it has left the bucket.
  function objectMd5Html(object) {
    if (object.stored === false) return "<span class='text-muted'>no longer stored</span>";
    return md5Html(object.md5Hash) || DASH;
  }

  function sizeHtml(bytes) {
    return escapeHtml(formatBytes(bytes)) || DASH;
  }

  function fileLineHtml(file) {
    var parts = [
      file.name
        ? "<span title='" + escapeHtml(file.name) + "'>" + escapeHtml(basename(file.name)) + "</span>"
        : "Archive .tgz",
      escapeHtml(formatBytes(file.size)),
      generationHtml(file.generation),
      file.md5Hash ? "MD5 " + md5Html(file.md5Hash) : "",
    ].filter(Boolean);
    return "<p class='version-file-line'>File: " + parts.join(" · ") + "</p>";
  }

  // "1 ZIP (new)", "2 ZIPs (1 new)", "2 ZIPs (unchanged)"; no qualifier when it isn't known.
  function zipCountText(objects) {
    var isNew = objects.filter(function (o) { return o.isNew === true; }).length;
    var old = objects.filter(function (o) { return o.isNew === false; }).length;
    var text = objects.length === 1 ? "1 ZIP" : objects.length + " ZIPs";
    if (isNew) return text + (objects.length === 1 ? " (new)" : " (" + isNew + " new)");
    return old === objects.length ? text + " (unchanged)" : text;
  }

  function zipToggleHtml(objects, group) {
    var ids = objects.map(function (o, i) { return "version-zip-" + group + "-" + i; }).join(" ");
    return "<button type='button' class='btn btn-link btn-xs version-zip-toggle' aria-expanded='false'" +
      " aria-controls='" + ids + "' data-zips='" + group + "' title='Show the ZIPs holding this series'>" +
      "<span class='glyphicon glyphicon-triangle-right' aria-hidden='true'></span>" +
      "<span class='sr-only'>Show ZIPs</span></button>" + escapeHtml(zipCountText(objects));
  }

  function zipRowsHtml(objects, group) {
    return objects.map(function (o, i) {
      var count = typeof o.count === "number" ? plural(o.count, "instance") : "";
      return "<tr class='version-zip-row collapse' id='version-zip-" + group + "-" + i + "' data-zip-group='" + group + "'>" +
        "<td colspan='2' class='version-zip-name' title='" + escapeHtml(o.name) + "'>└ " + escapeHtml(basename(o.name)) + "</td>" +
        "<td colspan='2'>" + escapeHtml(count) + "</td><td>" + sizeHtml(o.size) + "</td>" +
        "<td>" + generationHtml(o.generation) + "</td><td>" + objectMd5Html(o) + "</td></tr>";
    }).join("");
  }

  // The Size, Stored in and MD5 cells of one series, and the rows of its ZIPs when it has several.
  function seriesStorageHtml(st, hasBase, group) {
    var objects = (st && Array.isArray(st.objects)) ? st.objects : [];
    if (!objects.length) {
      return { cells: "<td>" + DASH + "</td><td>" + (st && hasBase ? "in .tgz" : DASH) + "</td><td>" + DASH + "</td>", rows: "" };
    }
    var size = typeof st.bytes === "number" ? st.bytes : objects.length === 1 ? objects[0].size : null;
    if (objects.length === 1) {
      return { cells: "<td>" + sizeHtml(size) + "</td><td>" + escapeHtml(zipCountText(objects)) + "</td><td>" + objectMd5Html(objects[0]) + "</td>", rows: "" };
    }
    return {
      cells: "<td>" + sizeHtml(size) + "</td><td>" + zipToggleHtml(objects, group) + "</td><td>" + DASH + "</td>",
      rows: zipRowsHtml(objects, group),
    };
  }

  function seriesDescriptionHtml(r) {
    return r.description
      ? "<td title='" + escapeHtml(r.description) + "'>" + escapeHtml(r.description) + "</td>"
      : "<td><span class='text-muted' title='" + escapeHtml(r.uid) + "'>&hellip;" + escapeHtml(r.uidTail) + "</span></td>";
  }

  // The series table of a series-ZIP version or an addition. Rows follow `changes.series`, each joined by UID
  // to where `storage.series` says it is stored, then any stored series the changes don't list.
  function versionStoredSeriesHtml(s, c, index) {
    var stored = Array.isArray(s.series) ? s.series : [];
    var changed = c.recorded && Array.isArray(c.series) ? c.series : [];
    var rows = changed.map(function (raw) {
      var st = stored.filter(function (x) { return x && String(x.uid) === String(raw && raw.uid); })[0];
      var r = versionSeriesRow(raw);
      return {
        st: st,
        modality: r.modality || (st && st.modality) || "",
        description: seriesDescriptionHtml({ description: r.description || (st && st.description) || "", uid: r.uid, uidTail: r.uidTail }),
        counts: r.counts,
        delta: r.delta,
        unchanged: r.unchanged,
      };
    });
    stored.forEach(function (st) {
      var listed = changed.some(function (raw) { return raw && String(raw.uid) === String(st && st.uid); });
      if (!st || listed) return;
      var r = versionSeriesRow(st);
      rows.push({
        st: st,
        modality: r.modality,
        description: seriesDescriptionHtml(r),
        counts: typeof st.count === "number" ? String(st.count) : "",
        delta: "",
        unchanged: false,
      });
    });
    if (!rows.length && !s.base) return "";

    var html = "<table class='table table-condensed version-series-table version-detail-table'><thead><tr>" +
      "<th>Modality</th><th>Series</th><th>Instances</th><th>Change</th><th>Size</th><th>Stored in</th><th>MD5</th></tr></thead><tbody>";
    if (s.base) {
      html += "<tr class='version-base-row'><td colspan='2' title='" + escapeHtml(s.base.name) + "'>Base archive .tgz</td><td></td><td></td>" +
        "<td>" + sizeHtml(s.base.size) + "</td><td>" + generationHtml(s.base.generation) + "</td><td>" + objectMd5Html(s.base) + "</td></tr>";
    }
    rows.forEach(function (row, i) {
      var storage = seriesStorageHtml(row.st, !!s.base, escapeHtml(index) + "-" + i);
      html += "<tr><td>" + escapeHtml(row.modality) + "</td>" + row.description + "<td>" + escapeHtml(row.counts) +
        "</td><td" + (row.unchanged ? " class='text-muted'" : "") + ">" + escapeHtml(row.delta) + "</td>" + storage.cells + "</tr>" + storage.rows;
    });
    return html + "</tbody></table>";
  }

  // A version's expanded detail. `index` is its place in the list: with the series' place, it makes the ids
  // of the nested ZIP rows unique (UIDs never go in an id).
  function versionDetailHtml(version, index) {
    var v = version || {};
    var s = v.storage || null;
    var c = v.changes || {};
    var html = "";
    if (s && s.available === false) {
      html += "<p class='text-muted version-storage-note'>Storage details for this version " +
        (s.reason === "gone" ? "are no longer stored." : "couldn't be read.") + "</p>";
    }
    if (!s || versionKind(v) === "tgz") {
      var file = versionFile(v);
      if (file) html += fileLineHtml(file);
      if (versionChangesSummary(c).expandable) html += versionSeriesTableHtml(c);
      else if (!c.recorded) html += "<p class='text-muted version-storage-note'>Series detail not recorded</p>";
    } else {
      html += versionStoredSeriesHtml(s, c, index === undefined ? 0 : index);
      if (c.seriesTruncated) html += moreSeriesNote();
    }
    if (s && s.seriesTruncated && !c.seriesTruncated) {
      html += "<p class='text-muted version-series-more'>More series than are listed here.</p>";
    }
    return html;
  }

  // ---- Completeness (#713) ----

  var STATES = ["receiving", "retrieving", "incomplete", "complete"];

  function firstValue(el) {
    return el && Array.isArray(el.Value) && el.Value.length ? el.Value[0] : undefined;
  }

  function normalizeCompleteness(c) {
    if (!c || typeof c !== "object") return null;
    var state = String(c.state || "").toLowerCase();
    if (STATES.indexOf(state) < 0) return null;
    var out = { state: state };
    if (c.reason !== undefined && c.reason !== null && String(c.reason).trim()) out.reason = String(c.reason).trim();
    var n = Number(c.sourceInstances);
    if (c.sourceInstances !== undefined && c.sourceInstances !== null && isFinite(n) && n >= 0) out.sourceInstances = n;
    return out;
  }

  // A QIDO study object (DICOM JSON) -> { state, reason?, sourceInstances? } or null (never compared).
  function completenessFromQido(obj) {
    var state = firstValue(obj && obj["00991003"]);
    if (state === undefined || state === null) return null;
    return normalizeCompleteness({
      state: state,
      reason: firstValue(obj["00991004"]),
      sourceInstances: firstValue(obj["00991005"]),
    });
  }

  var RECEIVING_TITLE = "Receiving images: more may still arrive";

  // -> null (show nothing) or { state, icon, spin, cls, label, title, text }:
  //   label: the worklist tooltip's lead; title: the full tooltip; text: the viewer's patient-bar line.
  function completenessDisplay(c) {
    c = normalizeCompleteness(c);
    if (!c) return null;
    if (c.state === "receiving") {
      return { state: c.state, icon: "glyphicon-hourglass", spin: false, cls: "sb-sync-receiving",
        label: "Receiving", title: RECEIVING_TITLE, text: "Receiving images…" };
    }
    if (c.state === "retrieving") {
      return { state: c.state, icon: "glyphicon-refresh", spin: true, cls: "sb-sync-retrieving",
        label: "Retrieving from source", title: "Retrieving from source" + (c.reason ? ": " + c.reason : ""),
        text: "Retrieving from source…" };
    }
    if (c.state === "incomplete") {
      var reason = c.reason || "fewer images than the source";
      var title = "Incomplete: " + reason;
      // The instance count the source lists, unless the reason already gives it ("source lists 40, ...").
      if (c.sourceInstances !== undefined && reason.indexOf(String(c.sourceInstances)) < 0) {
        title += ". Source lists " + plural(c.sourceInstances, "instance");
      }
      return { state: c.state, icon: "glyphicon-warning-sign", spin: false, cls: "sb-sync-incomplete",
        label: "Incomplete", title: title, text: "Incomplete: " + reason };
    }
    return null; // complete
  }

  // How the worklist row's storage icon itself changes, or null: Receiving has no icon of its own (#971).
  function completenessStorageHint(c) {
    var d = completenessDisplay(c);
    return d && d.state === "receiving" ? { cls: d.cls, title: d.title } : null;
  }

  // The worklist row's icon (goes next to the storage icon), or "" for nothing. `spinClass`: the page's
  // rotation class for the retrieving icon (index.html's rd-spin).
  function completenessIconHtml(c, spinClass) {
    var d = completenessDisplay(c);
    if (!d || d.state === "receiving") return "";
    var cls = "glyphicon " + d.icon + " sb-sync-icon " + d.cls + (d.spin && spinClass ? " " + spinClass : "");
    return "<span class='" + escapeHtml(cls) + "' title='" + escapeHtml(d.title) + "' aria-label='" + escapeHtml(d.title) + "'></span>";
  }

  var exported = {
    escapeHtml: escapeHtml,
    formatDateTime: formatDateTime,
    formatBytes: formatBytes,
    versionStorageLabel: versionStorageLabel,
    versionSizeCellHtml: versionSizeCellHtml,
    versionDetailExpandable: versionDetailExpandable,
    versionDetailHtml: versionDetailHtml,
    versionChangesSummary: versionChangesSummary,
    versionSeriesRow: versionSeriesRow,
    versionChangesCellHtml: versionChangesCellHtml,
    versionSeriesTableHtml: versionSeriesTableHtml,
    normalizeCompleteness: normalizeCompleteness,
    completenessFromQido: completenessFromQido,
    completenessDisplay: completenessDisplay,
    completenessStorageHint: completenessStorageHint,
    completenessIconHtml: completenessIconHtml,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = exported;
  if (typeof window !== "undefined") window.SBSourceSync = exported;
})(typeof window !== "undefined" ? window : globalThis);
