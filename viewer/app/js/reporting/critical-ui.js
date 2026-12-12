// Critical results in the worklist and the viewer (#387 / #492 R2-08): window.SBCriticalUI. Design:
// docs/diagnostic-reporting.md 4.4 (flag at sign, document the call, close, escalation), 9.4 (the record), 13.1 (routes);
// help: help/content/reporting/critical-results.md.
//
// Routes (api-server http/reporting-critical-routes.js):
//   GET  /reporting/critical?state=open|closed|all&study=<uid>   critical.view
//   GET  /reporting/critical/:id                                 critical.view   (:id = "<reportId>-<version n>")
//   POST /reporting/critical/:id/communicate {to, role?, method, at?, notes?, close?}   critical.close
//   POST /reporting/critical/:id/close {reason?}                                         critical.close
//
// What it offers the pages (each a one-line hook; the module does the rest):
//   - SBCriticalUI.available(config)         the org tracks critical results and the user has critical.view
//   - SBCriticalUI.openDialog({study?, id?, config, onChange?, onOpenStudy?})
//       a modal listing the open critical results (all, one study's, or one record), each with its communication record
//       and, for critical.close holders, the "Document communication" form (who / role / how / when / notes, close after)
//       and "Close without communication" (with a reason). Worklist toolbar button, worklist row flag, `?critical=<id>`
//       (the escalation email's link), the viewer reading bar badge.
//   - SBCriticalUI.afterSign(result, config)  the editor signed a version carrying the critical flag: open its record at
//       once so the call is documented while it is fresh (result = the editor's signed result {critical, reportId, version}).
//   - SBCriticalUI.barBadgeHtml(wl)           the reading-bar badge (data-rb="critical") for a flagged study.
//
// The finding, the patient and the communication record are PHI: textContent only, never innerHTML, never logged.
// The pure helpers are exported for test/critical-ui.test.js (module.exports).
(function (root) {
  "use strict";

  var METHODS = ["phone", "in_person", "portal", "secure_message"];
  var METHOD_LABELS = { phone: "Phone", in_person: "In person", portal: "Portal", secure_message: "Secure message" };
  var SEVERITY_LABELS = { critical: "Critical", urgent: "Urgent", unexpected: "Unexpected" };
  var STATE_LABELS = { open: "Not yet communicated", overdue: "Overdue", communicated: "Communicated", closed: "Closed" };
  var FLAG_PENDING = "critical_result_pending";
  var FLAG_OVERDUE = "critical_result_overdue";
  var LIMITS = { to: 200, role: 100, notes: 1000, reason: 500 };
  var ID_RE = /^[0-9a-f]{24}-[0-9]{1,4}$/;

  // ----- pure helpers ---------------------------------------------------------------------------------

  function hasPerm(perm, config) {
    if (typeof root.hasPerm === "function") return !!root.hasPerm(perm, config);
    return !!(config && Array.isArray(config.Permissions) && config.Permissions.indexOf(perm) >= 0);
  }

  /** The org tracks critical results (built-in reporting on, criticalResults not off) and the user may see them. */
  function available(config) {
    var r = config && config.Reporting;
    if (!r || !r.enabled) return false;
    if (r.criticalResults && r.criticalResults.enabled === false) return false;
    return hasPerm("critical.view", config);
  }

  function canClose(config) {
    return available(config) && hasPerm("critical.close", config);
  }

  function idFor(reportId, n) {
    var id = String(reportId || "").toLowerCase() + "-" + n;
    return ID_RE.test(id) ? id : null;
  }

  function validId(id) {
    return typeof id === "string" && ID_RE.test(id);
  }

  function methodLabel(m) { return METHOD_LABELS[m] || String(m || ""); }
  function severityLabel(s) { return SEVERITY_LABELS[s] || "Critical"; }

  /** {key, label} of a record's state; an open record past dueAt reads overdue before the sweep ran. */
  function stateOf(rec, now) {
    if (!rec) return { key: "open", label: STATE_LABELS.open };
    var t = now === undefined ? Date.now() : +now;
    var key = rec.state;
    if (key === "open" && (rec.overdue || (rec.dueAt && Date.parse(rec.dueAt) < t))) key = "overdue";
    return { key: key, label: STATE_LABELS[key] || String(key || "") };
  }

  function duration(ms) {
    var min = Math.max(0, Math.round(ms / 60000));
    if (min < 60) return min + " min";
    if (min < 2880) return Math.floor(min / 60) + " h " + (min % 60) + " min";
    return Math.floor(min / 1440) + " d " + Math.floor((min % 1440) / 60) + " h";
  }

  /** "due in 12 min" / "overdue by 1 h 5 min" / "closed" for the record's header. */
  function dueText(rec, now) {
    if (!rec) return "";
    if (rec.state === "closed") return rec.closedAt ? "Closed " + fmtTime(rec.closedAt) : "Closed";
    if (rec.state === "communicated") return "Communicated, not closed";
    var t = now === undefined ? Date.now() : +now;
    var due = Date.parse(rec.dueAt);
    if (!isFinite(due)) return "";
    return due >= t ? "Escalates in " + duration(due - t) : "Overdue by " + duration(t - due);
  }

  function fmtTime(v) {
    if (root.SBReportView && typeof root.SBReportView.formatTime === "function") return root.SBReportView.formatTime(v);
    var d = new Date(v);
    if (isNaN(d.getTime())) return "";
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  /** A Date -> the value of an <input type="datetime-local"> (local time, minutes). */
  function localInputValue(d) {
    var x = d instanceof Date ? d : new Date(d);
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    return x.getFullYear() + "-" + p(x.getMonth() + 1) + "-" + p(x.getDate()) + "T" + p(x.getHours()) + ":" + p(x.getMinutes());
  }

  /** One line of the communication record. */
  function communicationText(c) {
    var who = String(c.to || "") + (c.role ? " (" + c.role + ")" : "");
    var line = fmtTime(c.at) + ": " + who + ", " + methodLabel(c.method).toLowerCase() + ". Documented by " + (c.byName || c.by || "") + ".";
    return c.notes ? line + " " + c.notes : line;
  }

  /**
   * The communicate form as the server takes it. input: {to, role, method, at (datetime-local value or ""), notes, close}
   * -> {ok, errors: {field: message}, body}
   */
  function formState(input, now) {
    input = input || {};
    var errors = {};
    var to = String(input.to || "").trim();
    var role = String(input.role || "").trim();
    var notes = String(input.notes || "").trim();
    if (!to) errors.to = "Who was told is required.";
    else if (to.length > LIMITS.to) errors.to = "At most " + LIMITS.to + " characters.";
    if (role.length > LIMITS.role) errors.role = "At most " + LIMITS.role + " characters.";
    if (METHODS.indexOf(input.method) < 0) errors.method = "Choose how they were told.";
    if (notes.length > LIMITS.notes) errors.notes = "At most " + LIMITS.notes + " characters.";
    var at;
    if (input.at) {
      var d = new Date(input.at);
      var t = now === undefined ? Date.now() : +now;
      if (isNaN(d.getTime())) errors.at = "Enter a date and time.";
      else if (d.getTime() > t + 5 * 60000) errors.at = "The time cannot be in the future.";
      else at = d.toISOString();
    }
    var body = { to: to, method: input.method, close: input.close !== false };
    if (role) body.role = role;
    if (notes) body.notes = notes;
    if (at) body.at = at;
    return { ok: Object.keys(errors).length === 0, errors: errors, body: body };
  }

  function reasonState(text) {
    var t = String(text || "").trim();
    if (!t) return { ok: false, message: "A reason is required." };
    if (t.length > LIMITS.reason) return { ok: false, message: "At most " + LIMITS.reason + " characters." };
    return { ok: true, message: "", reason: t };
  }

  /** The list query for the dialog options. */
  function listPath(o) {
    o = o || {};
    var q = ["state=" + encodeURIComponent(o.showClosed ? "all" : "open")];
    if (o.study) q.push("study=" + encodeURIComponent(o.study));
    return "/reporting/critical?" + q.join("&");
  }

  function flagged(wl) {
    var f = wl && Array.isArray(wl.flags) ? wl.flags : [];
    return { pending: f.indexOf(FLAG_PENDING) >= 0, overdue: f.indexOf(FLAG_OVERDUE) >= 0 };
  }

  function escAttr(s) {
    return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; });
  }

  /** The reading-bar badge for a study with a critical result that is not closed ("" otherwise). Static text only. */
  function barBadgeHtml(wl, config) {
    var f = flagged(wl);
    if (!f.pending) return "";
    if (config !== undefined && !available(config)) return "";
    var label = f.overdue ? "Critical result overdue" : "Critical result pending";
    return '<button type="button" class="btn btn-danger btn-xs rb-critical" data-rb="critical" title="' + escAttr(label + ": document the communication") + '">' +
      '<span class="glyphicon glyphicon-exclamation-sign"></span> ' + escAttr(label) + "</button>";
  }

  /** The editor's signed result carried the critical flag -> the record id to document, or null. */
  function afterSignId(result) {
    if (!result || !result.ok || !result.critical || !result.version) return null;
    return idFor(result.reportId, result.version.n);
  }

  // ----- api -------------------------------------------------------------------------------------------

  function defaultToken() {
    var t = typeof root.getStoredBearerToken === "function" ? root.getStoredBearerToken() : null;
    if (!t) return null;
    return typeof t === "string" ? t : t.token || null;
  }

  function createApi(opts) {
    opts = opts || {};
    var fetchFn = opts.fetch || (typeof root.fetch === "function" ? root.fetch.bind(root) : null);
    function host() {
      if (typeof opts.apiHost === "string") return opts.apiHost;
      return typeof root.getApiHost === "function" ? root.getApiHost() : "/api/v1";
    }
    function call(method, path, body) {
      var headers = {};
      var t = (opts.getToken || defaultToken)();
      if (t) headers.Authorization = "Bearer " + t;
      var init = { method: method, headers: headers, cache: "no-store" };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      return fetchFn(host() + path, init).then(function (res) {
        return res.text().then(function (text) {
          var parsed = null;
          try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = null; }
          if (res.ok) return parsed;
          var err = new Error(parsed && (parsed.message || parsed.error) ? String(parsed.message || parsed.error) : "Request failed (" + res.status + ")");
          err.status = res.status;
          err.code = parsed && parsed.error;
          throw err;
        });
      }, function () {
        var err = new Error("Cannot reach the server");
        err.status = 0;
        throw err;
      });
    }
    return {
      list: function (o) { return call("GET", listPath(o)).then(function (r) { return (r && r.critical) || []; }); },
      get: function (id) { return call("GET", "/reporting/critical/" + encodeURIComponent(id)).then(function (r) { return r && r.critical; }); },
      communicate: function (id, body) { return call("POST", "/reporting/critical/" + encodeURIComponent(id) + "/communicate", body).then(function (r) { return r && r.critical; }); },
      close: function (id, body) { return call("POST", "/reporting/critical/" + encodeURIComponent(id) + "/close", body || {}).then(function (r) { return r && r.critical; }); },
    };
  }

  // ----- DOM --------------------------------------------------------------------------------------------

  var CSS = [
    ".sbcr-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:20000;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:40px 16px}",
    ".sbcr-dialog{background:#fff;color:#222;border-radius:6px;max-width:760px;width:100%;box-shadow:0 8px 30px rgba(0,0,0,.35);font-size:13px}",
    ".sbcr-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid #ddd}",
    ".sbcr-head h4{margin:0;flex:1;font-size:16px}",
    ".sbcr-body{padding:10px 14px;max-height:70vh;overflow:auto}",
    ".sbcr-foot{padding:8px 14px;border-top:1px solid #ddd;display:flex;gap:8px;align-items:center}",
    ".sbcr-foot .sbcr-spacer{flex:1}",
    ".sbcr-card{border:1px solid #ddd;border-left:4px solid #c9302c;border-radius:4px;padding:8px 10px;margin-bottom:10px}",
    ".sbcr-card.sbcr-closed{border-left-color:#999;opacity:.85}",
    ".sbcr-card.sbcr-communicated{border-left-color:#ec971f}",
    ".sbcr-line{margin:2px 0}",
    ".sbcr-state{font-weight:600;margin-left:6px}",
    ".sbcr-state-overdue{color:#c9302c}",
    ".sbcr-finding{font-weight:600;margin:4px 0}",
    ".sbcr-muted{color:#666}",
    ".sbcr-comms{margin:6px 0 0 0;padding-left:18px}",
    ".sbcr-form{margin-top:8px;padding-top:8px;border-top:1px dashed #ccc;display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:6px 10px}",
    ".sbcr-form label{display:block;font-weight:normal;margin:0}",
    ".sbcr-form .sbcr-wide{grid-column:1/-1}",
    ".sbcr-err{color:#c9302c;font-size:12px}",
    ".sbcr-actions{grid-column:1/-1;display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
    "@media (prefers-color-scheme: dark){.sbcr-dialog{background:#2b2b2b;color:#eee}.sbcr-card{border-color:#555}.sbcr-muted{color:#aaa}}",
  ].join("\n");

  function ensureCss(doc) {
    if (doc.getElementById("sbcr-style")) return;
    var s = doc.createElement("style");
    s.id = "sbcr-style";
    s.textContent = CSS;
    doc.head.appendChild(s);
  }

  function h(doc, tag, attrs, children) {
    var el = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v === undefined || v === null || v === false) return;
      if (k === "text") el.textContent = v;
      else if (k === "class") el.className = v;
      else el.setAttribute(k, v === true ? "" : v);
    });
    (children || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      el.appendChild(typeof c === "string" ? doc.createTextNode(c) : c);
    });
    return el;
  }

  var current = null; // one dialog at a time

  /**
   * opts: {config, study?, id?, api?, onChange?(record), onOpenStudy?(uid), document?}
   * -> {close(), reload()}
   */
  function openDialog(opts) {
    opts = opts || {};
    var doc = opts.document || root.document;
    if (current) current.close();
    ensureCss(doc);
    var config = opts.config || root.clientConfig;
    var api = opts.api || createApi();
    var mayClose = canClose(config);
    var showClosed = false;
    var lastFocus = doc.activeElement;

    var title = h(doc, "h4", { id: "sbcr-title", text: opts.id ? "Critical result" : opts.study ? "Critical results for this study" : "Critical results" });
    var closeX = h(doc, "button", { type: "button", class: "close", "aria-label": "Close", "data-sbcr": "close" }, ["×"]);
    var body = h(doc, "div", { class: "sbcr-body", "aria-live": "polite" });
    var toggle = opts.id ? null : h(doc, "label", { class: "sbcr-muted" }, [h(doc, "input", { type: "checkbox", "data-sbcr": "closed" }), " Show closed (7 days)"]);
    var foot = h(doc, "div", { class: "sbcr-foot" }, [toggle, h(doc, "span", { class: "sbcr-spacer" }), h(doc, "button", { type: "button", class: "btn btn-default btn-sm", "data-sbcr": "close", text: "Close" })]);
    var dialog = h(doc, "div", { class: "sbcr-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "sbcr-title" }, [h(doc, "div", { class: "sbcr-head" }, [title, closeX]), body, foot]);
    var backdrop = h(doc, "div", { class: "sbcr-backdrop", id: "sbcr-dialog" }, [dialog]);
    doc.body.appendChild(backdrop);

    function close() {
      if (!backdrop.parentNode) return;
      backdrop.parentNode.removeChild(backdrop);
      doc.removeEventListener("keydown", onKey, true);
      if (current === handle) current = null;
      if (lastFocus && typeof lastFocus.focus === "function") try { lastFocus.focus(); } catch (e) { /* gone */ }
    }
    function onKey(e) {
      if (e.key === "Escape") { e.stopPropagation(); close(); }
    }
    doc.addEventListener("keydown", onKey, true);
    backdrop.addEventListener("click", function (e) {
      if (e.target === backdrop) close();
      var a = e.target && e.target.closest ? e.target.closest("[data-sbcr]") : null;
      if (a && a.getAttribute("data-sbcr") === "close") close();
    });
    if (toggle) toggle.querySelector("input").addEventListener("change", function (e) { showClosed = !!e.target.checked; load(); });

    function message(text) {
      body.textContent = "";
      body.appendChild(h(doc, "p", { class: "sbcr-muted", text: text }));
    }

    function card(rec) {
      var s = stateOf(rec);
      var el = h(doc, "div", { class: "sbcr-card sbcr-" + s.key, "data-critical-id": rec.id });
      el.appendChild(h(doc, "div", { class: "sbcr-line" }, [
        h(doc, "span", { class: "label label-danger", text: severityLabel(rec.severity) }),
        h(doc, "span", { class: "sbcr-state sbcr-state-" + s.key, text: s.label }),
        h(doc, "span", { class: "sbcr-muted", text: " · " + dueText(rec) }),
      ]));
      var st = rec.study;
      if (st) {
        var line = [st.patientName, st.patientId && "MRN " + st.patientId, st.accession && "Acc " + st.accession, st.description, (st.modalities || []).join("/")].filter(Boolean).join(" · ");
        var row = h(doc, "div", { class: "sbcr-line" }, [line]);
        if (typeof opts.onOpenStudy === "function" && st.uid) {
          var open = h(doc, "button", { type: "button", class: "btn btn-link btn-xs", text: "Open study" });
          open.addEventListener("click", function () { close(); opts.onOpenStudy(st.uid); });
          row.appendChild(open);
        }
        el.appendChild(row);
      }
      if (rec.finding) el.appendChild(h(doc, "div", { class: "sbcr-finding", text: rec.finding }));
      el.appendChild(h(doc, "div", { class: "sbcr-line sbcr-muted", text: "Signed " + fmtTime(rec.at) + " by " + (rec.byName || rec.by || "") + " (version " + rec.version + ")" }));
      if (rec.communications && rec.communications.length) {
        el.appendChild(h(doc, "div", { class: "sbcr-line", text: "Communication:" }));
        el.appendChild(h(doc, "ul", { class: "sbcr-comms" }, rec.communications.map(function (c) { return h(doc, "li", { text: communicationText(c) }); })));
      }
      if (rec.state === "closed") {
        el.appendChild(h(doc, "div", { class: "sbcr-line sbcr-muted", text: "Closed " + fmtTime(rec.closedAt) + " by " + (rec.closedBy || "") + (rec.closeReason ? ". Reason: " + rec.closeReason : "") }));
      } else if (mayClose) {
        el.appendChild(form(rec));
      }
      return el;
    }

    function field(label, input, err, wide) {
      return h(doc, "div", { class: wide ? "sbcr-wide" : null }, [h(doc, "label", {}, [label, input]), err]);
    }

    function form(rec) {
      var uidp = "sbcr-" + rec.id + "-";
      var to = h(doc, "input", { class: "form-control input-sm", name: "to", id: uidp + "to", maxlength: LIMITS.to, placeholder: "Name", autocomplete: "off" });
      var role = h(doc, "input", { class: "form-control input-sm", name: "role", maxlength: LIMITS.role, placeholder: "e.g. ED attending", autocomplete: "off" });
      var method = h(doc, "select", { class: "form-control input-sm", name: "method" }, [h(doc, "option", { value: "", text: "Choose..." })].concat(METHODS.map(function (m) { return h(doc, "option", { value: m, text: METHOD_LABELS[m] }); })));
      var at = h(doc, "input", { class: "form-control input-sm", name: "at", type: "datetime-local", value: localInputValue(new Date()) });
      var notes = h(doc, "textarea", { class: "form-control input-sm", name: "notes", rows: "2", maxlength: LIMITS.notes, placeholder: "Optional, e.g. read back confirmed" });
      var closeBox = h(doc, "input", { type: "checkbox", name: "close", checked: true });
      var errs = {};
      ["to", "role", "method", "at", "notes"].forEach(function (k) { errs[k] = h(doc, "div", { class: "sbcr-err", role: "alert" }); });
      var status = h(doc, "span", { class: "sbcr-err", role: "alert" });
      var submit = h(doc, "button", { type: "submit", class: "btn btn-primary btn-sm", text: "Document communication" });
      var noComm = h(doc, "button", { type: "button", class: "btn btn-link btn-sm", text: "Close without communication..." });
      var f = h(doc, "form", { class: "sbcr-form", "aria-label": "Document the communication" }, [
        h(doc, "div", { class: "sbcr-wide sbcr-muted", text: "Who was told, how and when:" }),
        field("Told (name) ", to, errs.to),
        field("Role ", role, errs.role),
        field("How ", method, errs.method),
        field("When ", at, errs.at),
        field("Notes ", notes, errs.notes, true),
        h(doc, "div", { class: "sbcr-actions" }, [h(doc, "label", {}, [closeBox, " Close the critical result"]), submit, noComm, status]),
      ]);
      f.addEventListener("submit", function (e) {
        e.preventDefault();
        var s = formState({ to: to.value, role: role.value, method: method.value, at: at.value, notes: notes.value, close: closeBox.checked });
        Object.keys(errs).forEach(function (k) { errs[k].textContent = s.errors[k] || ""; });
        if (!s.ok) return;
        submit.disabled = true;
        status.textContent = "";
        api.communicate(rec.id, s.body).then(function (updated) {
          if (typeof opts.onChange === "function") opts.onChange(updated);
          load();
        }, function (err) {
          submit.disabled = false;
          status.textContent = (err && err.message) || "Not saved.";
        });
      });
      noComm.addEventListener("click", function () {
        var reason = root.prompt ? root.prompt("Why is this critical result closed without a documented communication? (e.g. flagged in error)") : null;
        if (reason === null || reason === undefined) return;
        var r = reasonState(reason);
        if (!r.ok) { status.textContent = r.message; return; }
        api.close(rec.id, { reason: r.reason }).then(function (updated) {
          if (typeof opts.onChange === "function") opts.onChange(updated);
          load();
        }, function (err) { status.textContent = (err && err.message) || "Not closed."; });
      });
      return f;
    }

    function render(list) {
      body.textContent = "";
      if (!list.length) {
        message(showClosed ? "No critical results in the last 7 days." : "No open critical results.");
        return;
      }
      list.forEach(function (rec) { body.appendChild(card(rec)); });
      var first = body.querySelector("input[name=to]");
      if (first && opts.focusForm !== false) first.focus();
    }

    function load() {
      message("Loading…");
      var p = opts.id ? api.get(opts.id).then(function (r) { return r ? [r] : []; }) : api.list({ study: opts.study, showClosed: showClosed });
      return p.then(render, function (err) {
        message(err && err.status === 404 ? "This critical result was not found, or you cannot see its study." : (err && err.message) || "Could not load the critical results.");
      });
    }

    var handle = { close: close, reload: load, element: backdrop };
    current = handle;
    load();
    return handle;
  }

  /** The editor signed: when the version carries the critical flag, open its record to document the call. */
  function afterSign(result, config) {
    var id = afterSignId(result);
    if (!id || !available(config || root.clientConfig)) return null;
    return openDialog({ id: id, config: config || root.clientConfig });
  }

  /** The `?critical=<id>` link of the escalation email -> the record's id, or null. */
  function idFromSearch(search) {
    var m = /[?&]critical=([^&#]*)/.exec(String(search || ""));
    if (!m) return null;
    var id = decodeURIComponent(m[1]);
    return validId(id) ? id : null;
  }

  var api = {
    METHODS: METHODS,
    FLAG_PENDING: FLAG_PENDING,
    FLAG_OVERDUE: FLAG_OVERDUE,
    available: available,
    canClose: canClose,
    idFor: idFor,
    validId: validId,
    methodLabel: methodLabel,
    severityLabel: severityLabel,
    stateOf: stateOf,
    dueText: dueText,
    communicationText: communicationText,
    formState: formState,
    reasonState: reasonState,
    listPath: listPath,
    flagged: flagged,
    barBadgeHtml: barBadgeHtml,
    afterSignId: afterSignId,
    idFromSearch: idFromSearch,
    localInputValue: localInputValue,
    createApi: createApi,
    openDialog: openDialog,
    afterSign: afterSign,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.SBCriticalUI = api;
})(typeof window !== "undefined" ? window : globalThis);
