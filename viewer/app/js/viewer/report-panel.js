// Viewer Report panel: a collapsible third grid column (an overlay on narrow screens) that shows the current study's
// reports through js/report-view.js (window.SBReportView): reports received over HL7 and, with reporting on
// (clientConfig.Reporting.enabled, #492), reports signed in SafeBridge. With reporting on the panel has two tabs
// (docs/diagnostic-reporting.md 7.1): "Reports" (this study) and "Priors" (the patient's other studies and their
// reports, from the viewer's related-study search, passed in with setRelatedStudies). The editor column itself is
// js/reporting/report-editor.js (R1-04/R1-07); this panel is its received/signed reports view.
// Classic script (global `ReportPanel`, loaded by portal/viewer.html after utils.js and report-view.js); also
// `module.exports` for the pure helpers (test/report-panel.test.js).
//
// Never part of the rendering pipeline: every failure here just leaves the panel hidden.
// Hidden entirely unless the study has reports, HL7 reports are on (clientConfig.Hl7.reports) or reporting is on;
// nothing is requested at all unless clientConfig.Hl7.enabled or clientConfig.Reporting.enabled.
// A click on a smart reference in a report goes to setReferenceHandler's function (the viewer adapter's
// applyReference, wired by the viewer); without one it fires a cancelable `sb-report-reference` window event
// ({detail: {ref, reportId, studyUid}}) and, if nobody handles it, opens the viewer deep link (?ref=) in a new tab.

(function (root) {
  "use strict";

  function reportingOn(config) {
    return !!(config && config.Reporting && config.Reporting.enabled);
  }

  /** May this user read reports? (GET /bucket/:id/reports needs report.view; a config without Permissions: yes.) */
  function canViewReports(config) {
    if (!config || !Array.isArray(config.Permissions)) return true;
    if (typeof root.hasPerm === "function") return !!root.hasPerm("report.view", config);
    return config.Permissions.indexOf("report.view") >= 0;
  }

  /** Should the report API be asked about this study at all? */
  function shouldFetch(config) {
    return !!(config && ((config.Hl7 && config.Hl7.enabled) || reportingOn(config)) && canViewReports(config));
  }

  /** Is the toggle button shown? (reports exist, or reports are on so a late one can appear). */
  function shouldShow(config, reports) {
    if (Array.isArray(reports) && reports.length) return true;
    return !!(config && ((config.Hl7 && config.Hl7.reports) || reportingOn(config)));
  }

  /** Reports + Priors tabs (reporting on); a single report view otherwise (HL7 only, unchanged). */
  function useTabs(config) {
    return reportingOn(config);
  }

  /** What the Reports tab says when the study has none. */
  function emptyText(config) {
    return reportingOn(config) ? "No report has been signed or received for this study yet." : "No report has been received for this study.";
  }

  /** Count badge text on the toggle: "" for none, "3" for three. */
  function badgeText(reports) {
    var n = Array.isArray(reports) ? reports.length : 0;
    return n ? String(n) : "";
  }

  /** Toggle tooltip: "Report (Final)" / "Report (none)". */
  function toggleTitle(reports, statusShort) {
    var list = Array.isArray(reports) ? reports : [];
    if (!list.length) return "Report (none yet)";
    var newest = list.slice().sort(function (a, b) {
      return (Date.parse(b.statusAt) || 0) - (Date.parse(a.statusAt) || 0);
    })[0];
    var label = statusShort ? statusShort(newest.status) : String(newest.status || "");
    return "Report" + (label ? " (" + label + ")" : "");
  }

  /** "Priors (3)" / "Priors". */
  function priorsTabLabel(priors) {
    var n = Array.isArray(priors) ? priors.length : 0;
    return n ? "Priors (" + n + ")" : "Priors";
  }

  var state = { open: false, view: null, reports: [], config: null, studyUid: "", tab: "reports", related: null, onReference: null };

  function $id(id) { return document.getElementById(id); }

  function setOpen(open) {
    state.open = !!open;
    var shell = document.querySelector(".viewer-shell");
    if (shell) shell.classList.toggle("report-open", state.open);
    var btn = $id("btn-report-toggle");
    if (btn) btn.classList.toggle("active", state.open);
    if (state.open) renderBody();
    // The viewports resize with the grid column; tell listeners (ViewportGrid observes its container,
    // this covers anything keyed on window resize).
    try { window.dispatchEvent(new Event("resize")); } catch (e) { /* ignore */ }
  }

  function handleReference(ref, ctx) {
    if (typeof state.onReference === "function") return state.onReference(ref, ctx);
    var ev = null;
    try {
      ev = new CustomEvent("sb-report-reference", { cancelable: true, detail: { ref: ref, reportId: ctx.reportId, studyUid: ctx.studyUid } });
      window.dispatchEvent(ev);
    } catch (e) { ev = null; }
    if (ev && ev.defaultPrevented) return;
    window.open(SBReportView.viewerRefUrl(ctx.studyUid || state.studyUid, ctx.reportId, ref.id), "_blank");
  }

  function viewOpts() {
    var c = state.config || {};
    return {
      studyUid: state.studyUid,
      onReference: handleReference,
      canViewPrelim: typeof root.hasPerm === "function" ? !!root.hasPerm("report.view_prelim", c) : true,
      pdf: !(c.Reporting && c.Reporting.distribution && c.Reporting.distribution.pdfDownload === false),
    };
  }

  function priors() {
    return SBReportView.priorStudies(state.related || [], state.studyUid);
  }

  function renderReports(host) {
    if (!state.reports.length) {
      host.textContent = emptyText(state.config);
      host.classList.add("text-muted");
      return null;
    }
    host.classList.remove("text-muted");
    return SBReportView.renderStudyReports(host, state.reports, viewOpts());
  }

  function renderBody() {
    var host = $id("report-panel-body");
    if (!host || !root.SBReportView) return;
    if (state.view) { state.view.destroy(); state.view = null; }
    host.textContent = "";
    if (!useTabs(state.config)) {
      host.className = "card-body report-panel-body";
      state.view = renderReports(host);
      return;
    }
    host.className = "card-body report-panel-body rp-tabbed";
    var tabs = document.createElement("ul");
    tabs.className = "nav nav-tabs rp-tabs";
    tabs.setAttribute("role", "tablist");
    var pane = document.createElement("div");
    pane.className = "rp-pane";
    pane.setAttribute("role", "tabpanel");
    [["reports", "Reports"], ["priors", priorsTabLabel(priors())]].forEach(function (t) {
      var li = document.createElement("li");
      li.className = state.tab === t[0] ? "active" : "";
      var a = document.createElement("a");
      a.href = "#";
      a.textContent = t[1];
      a.setAttribute("role", "tab");
      a.setAttribute("data-tab", t[0]);
      a.setAttribute("aria-selected", state.tab === t[0] ? "true" : "false");
      a.addEventListener("click", function (e) {
        e.preventDefault();
        if (state.tab === t[0]) return;
        state.tab = t[0];
        renderBody();
      });
      li.appendChild(a);
      tabs.appendChild(li);
    });
    host.appendChild(tabs);
    host.appendChild(pane);
    if (state.tab === "priors") {
      if (state.related === null) {
        pane.textContent = "Looking for prior studies...";
        pane.className = "rp-pane text-muted";
      } else {
        state.view = SBReportView.renderPriors(pane, priors(), viewOpts());
      }
    } else {
      state.view = renderReports(pane);
    }
  }

  // The viewer's related-study search result (rows {studyInstanceUID, studyDate, studyDescription, modalities}, the
  // current study included). Re-renders the Priors tab when it is showing.
  function setRelatedStudies(list) {
    state.related = Array.isArray(list) ? list.slice() : [];
    if (state.open && useTabs(state.config)) renderBody();
  }

  // fn(ref, {reportId, studyUid}): what a click on a smart reference does (the viewer adapter's applyReference).
  function setReferenceHandler(fn) {
    state.onReference = typeof fn === "function" ? fn : null;
  }

  function init(opts) {
    state.config = (opts && opts.config) || null;
    state.studyUid = (opts && opts.studyUid) || "";
    if (opts && Array.isArray(opts.related)) state.related = opts.related.slice();
    if (opts && typeof opts.onReference === "function") state.onReference = opts.onReference;
    var btn = $id("btn-report-toggle");
    if (!btn || !state.studyUid || !root.SBReportView || !shouldFetch(state.config)) return Promise.resolve();
    function show() {
      btn.style.display = shouldShow(state.config, state.reports) ? "" : "none";
      var badge = $id("btn-report-badge");
      if (badge) badge.textContent = badgeText(state.reports);
      btn.title = toggleTitle(state.reports, SBReportView.statusShort);
    }
    btn.addEventListener("click", function () { setOpen(!state.open); });
    var close = $id("report-panel-close");
    if (close) close.addEventListener("click", function () { setOpen(false); });
    show();
    return SBReportView.loadStudyReports(state.studyUid).then(function (list) {
      state.reports = list;
      show();
      if (state.open) renderBody();
      // A final/corrected report is the thing the reader came for: open it on wide screens.
      if (list.length && !state.open && window.matchMedia && window.matchMedia("(min-width: 1100px)").matches) setOpen(true);
    }, function (e) {
      if (root.console) console.warn("[report-panel] reports unavailable", e && e.message ? e.message : e);
    });
  }

  var api = {
    shouldFetch: shouldFetch,
    shouldShow: shouldShow,
    useTabs: useTabs,
    emptyText: emptyText,
    badgeText: badgeText,
    toggleTitle: toggleTitle,
    priorsTabLabel: priorsTabLabel,
    init: init,
    setOpen: setOpen,
    setRelatedStudies: setRelatedStudies,
    setReferenceHandler: setReferenceHandler,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.ReportPanel = api;
})(typeof window !== "undefined" ? window : globalThis);
