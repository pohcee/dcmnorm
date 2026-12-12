// Reading bar (#385, reading worklist): the slim strip in the viewer's patient-info bar that lets a
// radiologist work a queue without going back to the worklist - Mark final / Prelim / Release /
// Skip / Hold / Next, the SLA clock, the claim heartbeat, presence ("Also open by ...") and the
// "images added" banner. Design: docs/reading-worklist.md sections 7-8; API: the /v1/reading/*
// routes (api-server/http/handlers/reading.js).
//
// Classic script (global `ReadingBar`, loaded by portal/viewer.html after utils.js); also
// `module.exports` for the pure helpers (test/reading-bar.test.js). The DOM/network half only runs
// in a browser and only after ReadingBar.init().
//
// Principles:
//  - Viewing never depends on the claim. Every failure here degrades to "the reading actions are
//    disabled"; nothing blocks images.
//  - Active (reading actions) only when the URL has rs=<session uuid> AND Reading.enabled. Without
//    rs the bar only does presence ("viewing" beacons + "Also open by").
//  - No release on page unload: the lease (leaseSec, default 120) expires on its own, and a
//    navigator.sendBeacon cannot carry the Bearer token, so there is nothing safe to send.
//  - Built-in reporting (#492 R1-07, docs/diagnostic-reporting.md 4.1, 13.2): the viewer hands the bar a report
//    bridge (setReport, js/viewer/viewer-reporting.js). While the editor has content and the user may sign,
//    Mark final / Prelim become Sign final / Sign prelim: they sign through the editor (its confirmation, the
//    server's version + reading-state write) and then go on to the next study as Mark does. With an empty editor
//    they Mark as before; a 409 report_required (reporting.requireReportToMark) says a report must be signed and
//    shows the editor. The claim drives the editor: someone else holding it -> read only; mine again -> editable.
//  - Own fetch wrapper instead of utils.js's request(): request() throws away the response body of a
//    409 (we need the current claim holder), turns 204 into "" and pops alert() on a 500 / network
//    error - none of which a background heartbeat may do.

(function (root) {
  "use strict";

  // ---------------------------------------------------------------------------------------------
  // Pure helpers (node-tested)

  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /** The session id from the URL's `rs`, or "" when absent/malformed. */
  function parseSessionId(search) {
    var rs = new URLSearchParams(search || "").get("rs") || "";
    return UUID_RE.test(rs) ? rs.toLowerCase() : "";
  }

  /**
   * Viewer URL for the next study: keeps every query parameter of the current URL (api host
   * overrides, nocache ...) except the per-study ones, then sets the study and session.
   * `studyUid` / `studyUID` aliases of the study param are dropped so only one remains.
   * openSource (optional, the `src` param): how it is opened (read_next | other), viewer session metrics' open_source (#868).
   */
  var PER_STUDY_PARAMS = ["studyinstanceuid", "studyuid", "coldstart", "purgecache", "src", "t0"];
  function buildNextUrl(search, nextUid, session, basePath, org, openSource) {
    var src = new URLSearchParams(search || "");
    var out = new URLSearchParams();
    src.forEach(function (value, key) {
      if (PER_STUDY_PARAMS.indexOf(key.toLowerCase()) !== -1 || key === "rs") return;
      out.append(key, value);
    });
    out.set("studyinstanceuid", nextUid);
    out.set("rs", session);
    // Reading-group mode: the study's org (the token itself stays in this tab's sessionStorage, never in the URL).
    if (org) out.set("ro", org);
    if (openSource) out.set("src", openSource);
    return (basePath || "viewer.html") + "?" + out.toString();
  }

  /** Same URL with the session kept - used by "Reload series" when nothing finer-grained exists. */
  function buildReloadUrl(search, basePath) {
    return (basePath || "viewer.html") + "?" + new URLSearchParams(search || "").toString();
  }

  /**
   * SLA countdown for a dueAt (ISO string / Date / ms). `level` drives the badge colour:
   * ok, warn (< 15 min left), late (overdue).
   */
  function slaText(dueAt, now) {
    if (!dueAt) return { text: "", level: "none", overdue: false };
    var due = new Date(dueAt).getTime();
    if (!isFinite(due)) return { text: "", level: "none", overdue: false };
    var diff = due - (now === undefined ? Date.now() : new Date(now).getTime());
    var abs = Math.abs(diff);
    var mins = Math.floor(abs / 60000);
    var span;
    if (mins < 1) span = "<1m";
    else if (mins < 60) span = mins + "m";
    else if (mins < 24 * 60) span = Math.floor(mins / 60) + "h " + (mins % 60 ? (mins % 60) + "m" : "").trim();
    else span = Math.floor(mins / 1440) + "d " + (Math.floor((mins % 1440) / 60) ? Math.floor((mins % 1440) / 60) + "h" : "");
    span = span.trim();
    if (diff < 0) return { text: "Overdue " + span, level: "late", overdue: true };
    return { text: "Due in " + span, level: diff < 15 * 60000 ? "warn" : "ok", overdue: false };
  }

  var PRIORITY_NAMES = ["STAT", "Urgent", "Routine", "Low"];
  function priorityLabel(priority) {
    return PRIORITY_NAMES[priority] || "";
  }

  var STATE_LABELS = {
    unread: "Unread", arriving: "Arriving", in_progress: "In progress", preliminary: "Preliminary",
    final: "Final", addended: "Addended", on_hold: "On hold", not_reading: "Not reading", scheduled: "Scheduled",
  };
  function stateLabel(state) {
    return STATE_LABELS[state] || state || "";
  }

  /** States a reader can take over a claim on (a report-bearing state may be claimed for the final read). */
  var CLAIMABLE_STATES = ["unread", "in_progress", "preliminary", "arriving"];

  /**
   * The ownership/phase model the buttons depend on:
   *   "off"       - bar not active (no rs / reading disabled)
   *   "loading"   - first GET not answered yet
   *   "mine"      - I hold a live claim on this study
   *   "other"     - someone else holds it (Take over offered)
   *   "lost"      - I held it and the server says it's gone (taken over / expired)
   *   "free"      - nobody holds it and it can't be / wasn't claimed (final, on hold, no _wl ...)
   *   "done"      - Nothing left to read (Read next answered 204)
   */
  function ownershipOf(wl, me, claimLost, session) {
    if (!wl) return "free";
    var claim = wl.claim;
    var live = !!claim && wl.claimLive !== false && (!claim.leaseUntil || new Date(claim.leaseUntil).getTime() > Date.now());
    if (live) {
      var mine = String(claim.user || "").toLowerCase() === String(me || "").toLowerCase() ||
        (!!session && claim.session === session);
      return mine ? "mine" : "other";
    }
    return claimLost ? "lost" : "free";
  }

  /**
   * Which buttons are enabled. ctx: {active, phase, state (effective), caps {canMarkRead, canHold,
   * canClaim}, busy, sign, reportRequired}. Reading actions need my live claim; Next only needs the
   * bar to be active (Next without a claim simply doesn't skip anything). reportRequired (GET
   * /reading/studies/:uid, reporting.requireReportToMark with no signed report, #1099): a plain Mark
   * would be refused, so final / prelim stay off unless they sign through the editor.
   */
  function buttonStates(ctx) {
    var none = { final: false, prelim: false, release: false, skip: false, hold: false, next: false,
      claim: false, takeover: false, holdMode: "hold" };
    if (!ctx || !ctx.active) return none;
    var caps = ctx.caps || {};
    var canMark = caps.canMarkRead !== false;
    // ctx.sign {final, prelim}: signing through the report editor (signKinds): the sign permission replaces Mark's.
    var sign = ctx.sign || {};
    var canFinal = sign.final ? true : canMark && !ctx.reportRequired;
    var canPrelim = sign.prelim ? true : canMark && !ctx.reportRequired;
    var canHold = caps.canHold !== false;
    var canClaim = caps.canClaim !== false;
    var s = ctx.state || "";
    var idle = !ctx.busy;
    var mine = ctx.phase === "mine";
    var out = {
      final: false, prelim: false, release: false, skip: false, hold: false,
      next: idle && canClaim && ctx.phase !== "loading" && ctx.phase !== "off" && ctx.phase !== "done",
      claim: false, takeover: false, holdMode: s === "on_hold" ? "unhold" : "hold",
    };
    if (mine) {
      out.final = idle && canFinal && s !== "final" && s !== "addended";
      out.prelim = idle && canPrelim && (s === "in_progress" || s === "unread");
      out.release = idle && (s === "in_progress" || s === "preliminary");
      out.skip = idle && canClaim && s !== "final" && s !== "addended";
      out.hold = idle && canHold && s !== "final" && s !== "addended";
    }
    if (ctx.phase === "other") out.takeover = idle && canClaim;
    // Claim again: expired/lost with nobody else on it, or a free, claimable study.
    if (ctx.phase === "lost" || (ctx.phase === "free" && CLAIMABLE_STATES.indexOf(s) !== -1)) out.claim = idle && canClaim;
    // A study on hold can be resumed by anyone allowed to hold: unhold -> claimable again.
    if (ctx.phase === "free" && s === "on_hold") out.hold = idle && canHold;
    return out;
  }

  /**
   * Labels of the two reading buttons: Sign final / Sign prelim while signing through the report editor
   * (sign = {final, prelim} from the bridge), Mark final / Prelim otherwise; with reportRequired the
   * title says why a Mark is off.
   */
  var REPORT_REQUIRED_TITLE = "A signed report is required before this study can be marked read";
  function markLabels(sign, reportRequired) {
    var s = sign || {};
    return {
      final: s.final
        ? { label: "Sign final", title: "Sign the report final and go to the next study (Ctrl/Cmd+Enter)" }
        : { label: "Mark final", title: reportRequired ? REPORT_REQUIRED_TITLE : "Mark final (Ctrl/Cmd+Enter)" },
      prelim: s.prelim
        ? { label: "Sign prelim", title: "Sign the report preliminary and go to the next study (Ctrl/Cmd+Shift+Enter)" }
        : { label: "Prelim", title: reportRequired ? REPORT_REQUIRED_TITLE : "Mark preliminary (Ctrl/Cmd+Shift+Enter)" },
    };
  }

  /** The editor's read-only change for an ownership phase change, or null (nothing to tell it). */
  function reportClaimEffect(prevPhase, phase) {
    if (phase === prevPhase) return null;
    if (phase === "mine") return "claimed";
    if (phase === "other" || phase === "lost") return "readonly";
    return null;
  }

  var REPORT_REQUIRED_TEXT = "A signed report is required before this study can be marked read. Write the report, then use Sign final or Sign prelim.";

  /** Message for the heartbeat's 409 (`claim` = current holder or null). */
  function claimLossMessage(claim) {
    if (claim && (claim.name || claim.user)) return (claim.name || claim.user) + " took over this study";
    return "Your claim expired";
  }

  function claimedByText(claim) {
    if (!claim) return "";
    var who = claim.name || claim.user || "Someone";
    var mins = claim.at ? Math.max(0, Math.round((Date.now() - new Date(claim.at).getTime()) / 60000)) : null;
    return who + " is reading this study" + (mins !== null && mins >= 1 ? " (" + mins + " min)" : "");
  }

  /** "Neuro STAT · 3 left" from the session counts reply (lists: [{id,name,count}]). */
  function positionText(lists) {
    if (!Array.isArray(lists) || !lists.length) return "";
    var total = 0;
    lists.forEach(function (l) { total += Number(l && l.count) || 0; });
    var name = lists.length === 1 ? lists[0].name : lists.length + " lists";
    return name + " · " + total + " left";
  }

  /** "Also open by Dr Park, Dr Lee" from {uid: [{user,name,mode}]} - excludes me. */
  function presenceText(presenceForUid, me) {
    var who = [];
    (presenceForUid || []).forEach(function (p) {
      if (!p || String(p.user || "").toLowerCase() === String(me || "").toLowerCase()) return;
      var label = (p.name || p.user) + (p.mode === "reading" ? " (reading)" : "");
      if (who.indexOf(label) === -1) who.push(label);
    });
    return who.length ? "Also open by " + who.join(", ") : "";
  }

  function hasImagesAdded(wl) {
    return !!(wl && Array.isArray(wl.flags) && wl.flags.indexOf("images_added") !== -1);
  }

  /**
   * Applies a live `study` push (wl = the effective view, as GET /reading/studies/:uid returns) to the
   * bar's ownership model. prev: {phase, claimLost}. Returns {phase, claimLost, notice}; notice is plain
   * text, set only at the moment the claim moved from me to someone else (an immediate takeover notice
   * instead of waiting up to a heartbeat for the 409). A claim that merely disappeared is not announced:
   * it is usually my own Mark final / Release, and the heartbeat still reports a real expiry.
   */
  function applyLiveStudy(prev, wl, me, session) {
    var claimLost = !!(prev && prev.claimLost);
    var phase = ownershipOf(wl, me, claimLost, session);
    var notice = null;
    if (phase === "mine") {
      claimLost = false;
    } else if (prev && prev.phase === "mine" && phase === "other") {
      claimLost = true;
      notice = claimLossMessage(wl && wl.claim) + ". Reading actions are off; you can still view.";
    } else if (phase === "other") {
      claimLost = claimLost || (prev && prev.phase === "mine");
    }
    return { phase: phase, claimLost: claimLost, notice: notice };
  }

  /**
   * "Linked: 2 more studies (CT ABD, CT CHEST)" with each description a link to that study in the same
   * reading session. hrefFor(uid) -> URL. Escapes everything it prints.
   */
  function linkedStudiesHtml(links, hrefFor, escape) {
    if (!Array.isArray(links) || !links.length) return "";
    var e = escape || function (x) { return String(x); };
    var items = links.map(function (l) {
      var label = String((l && (l.description || l.modality)) || (l && l.uid) || "study");
      return '<a href="' + e(hrefFor(l.uid)) + '" class="rb-link-open">' + e(label) + "</a>";
    });
    return "Linked: " + links.length + " more stud" + (links.length === 1 ? "y" : "ies") + " (" + items.join(", ") + ")";
  }

  /** True when the Score (peer review) button applies: pending, not my own read, allowed to mark. */
  function peerScoreAvailable(wl, me, caps) {
    if (!wl || !wl.peerReview || wl.peerReview.state !== "pending") return false;
    if (caps && caps.canMarkRead === false) return false;
    var lc = function (x) { return String(x || "").toLowerCase(); };
    if (me && (lc(wl.finalBy) === lc(me) || (wl.peerReview.author && lc(wl.peerReview.author) === lc(me)))) return false;
    return true;
  }

  /** Reading-group context from the URL: {group, org} or null. rg is a 24-hex group id. */
  function parseGroupParams(search) {
    var q = new URLSearchParams(search || "");
    var rg = q.get("rg") || "";
    if (!/^[0-9a-f]{24}$/i.test(rg)) return null;
    return { group: rg.toLowerCase(), org: (q.get("ro") || "").toLowerCase() };
  }

  /** Request for the next study: group mode goes to the group endpoint, which needs the reader's own token. */
  function nextRequest(group, session, extra) {
    var body = { session: session };
    if (extra && extra.skip) {
      body.skip = extra.skip;
      body.reason = extra.reason;
      if (group && group.org) body.skipOrg = group.org;
    }
    return group
      ? { path: "/reading/groups/" + encodeURIComponent(group.group) + "/next", body: body, home: true }
      : { path: "/reading/next", body: body, home: false };
  }

  var SKIP_REASONS = ["Needs priors", "Outside my expertise", "Images incomplete"];

  /**
   * Hotkey map (Ctrl/Cmd based, so none collide with the plain-letter tool keys). Returns the action
   * name or null for a KeyboardEvent-like object.
   */
  function hotkeyAction(event) {
    if (!event || !(event.ctrlKey || event.metaKey) || event.altKey) return null;
    if (event.key === "Enter") return event.shiftKey ? "prelim" : "final";
    if (event.key === "]" && !event.shiftKey) return "next";
    return null;
  }

  var api = {
    parseSessionId: parseSessionId, buildNextUrl: buildNextUrl,
    buildReloadUrl: buildReloadUrl, slaText: slaText, priorityLabel: priorityLabel, stateLabel: stateLabel,
    ownershipOf: ownershipOf, buttonStates: buttonStates, claimLossMessage: claimLossMessage,
    claimedByText: claimedByText, positionText: positionText, presenceText: presenceText,
    linkedStudiesHtml: linkedStudiesHtml, peerScoreAvailable: peerScoreAvailable, parseGroupParams: parseGroupParams,
    nextRequest: nextRequest,
    hasImagesAdded: hasImagesAdded, applyLiveStudy: applyLiveStudy, hotkeyAction: hotkeyAction, SKIP_REASONS: SKIP_REASONS,
    CLAIMABLE_STATES: CLAIMABLE_STATES, markLabels: markLabels, reportClaimEffect: reportClaimEffect, REPORT_REQUIRED_TEXT: REPORT_REQUIRED_TEXT,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (typeof window === "undefined" || typeof document === "undefined" || typeof jQuery === "undefined") {
    if (root) root.ReadingBar = api;
    return;
  }

  // ---------------------------------------------------------------------------------------------
  // Browser half

  var $ = jQuery;
  var S = {
    inited: false,
    enabled: false, session: "", uid: "", me: "",
    cfg: null, caps: {}, heartbeatSec: 30,
    group: null, links: [], peerOpen: false, wl: null, phase: "off", claimLost: false, busy: false, notice: "", noticeKind: "info", done: false,
    positionLists: null, presence: [], live: null, tickN: 0, timer: null, slaTimer: null, tickInFlight: false,
    report: null, reportPhase: null, reportRequired: false,
  };

  // The report bridge's sign kinds ({final, prelim}); none without a bridge or an editor with content.
  function signKindsNow() {
    if (!S.report || typeof S.report.signKinds !== "function") return { final: false, prelim: false };
    try { return S.report.signKinds() || { final: false, prelim: false }; } catch (e) { return { final: false, prelim: false }; }
  }

  // Tells the report editor about a claim change (13.2): read only while someone else holds it, editable when it is mine.
  function syncReportClaim() {
    if (!S.report || !S.session) return;
    var effect = reportClaimEffect(S.reportPhase, S.phase);
    if (S.phase !== "loading") S.reportPhase = S.phase;
    try {
      if (effect === "claimed") S.report.claimed();
      else if (effect === "readonly") {
        var c = S.wl && S.wl.claim;
        S.report.setReadOnly(true, { reason: "claim", by: S.phase === "other" && c ? c.name || c.user || "" : "" });
      }
    } catch (e) {
      if (root.console) console.warn("[reading-bar] report editor update failed", e && e.message ? e.message : e);
    }
  }

  function esc(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Minimal JSON fetch against the API: resolves {status, body}; never throws on HTTP errors and
  // never alert()s. Network failures resolve to {status: 0}.
  // home=true: the reader's OWN token (group-level routes). In reading-group mode viewer.html replaced
  // getStoredBearerToken with the study's org token and kept the original as window.__sbHomeToken.
  function call(method, path, data, home) {
    var tokenFn = home && typeof window.__sbHomeToken === "function" ? window.__sbHomeToken : typeof getStoredBearerToken === "function" ? getStoredBearerToken : null;
    var token = tokenFn ? tokenFn() : null;
    var headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    var opts = { method: method, headers: headers, cache: "no-store" };
    if (data !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(data);
    }
    return fetch(getApiHost() + path, opts).then(function (res) {
      if (res.status === 204) return { status: 204, body: null };
      return res.text().then(function (text) {
        var body = null;
        try { body = text ? JSON.parse(text) : null; } catch (e) { body = { error: text }; }
        return { status: res.status, body: body };
      });
    }).catch(function () { return { status: 0, body: null }; });
  }

  function errText(res) {
    return (res && res.body && res.body.error) || (res && res.status ? "Request failed (" + res.status + ")" : "Network error");
  }

  function studyPath(suffix) {
    return "/reading/studies/" + encodeURIComponent(S.uid) + (suffix || "");
  }

  function meUsername() {
    try {
      var p = parseJwtPayload(getStoredBearerToken()) || {};
      return String(p.username || p.user || p.sub || "").toLowerCase();
    } catch (e) { return ""; }
  }

  function effectiveState() {
    return S.wl ? (S.wl.effectiveState || S.wl.state || "") : "";
  }

  // ----- rendering -----

  function render() {
    var $bar = $("#reading-bar");
    if (!$bar.length) return;
    var canScore = peerScoreAvailable(S.wl, S.me, S.caps);
    var presence = presenceText(S.presence, S.me);
    // Not for my own presence alone: that was an empty strip over the images.
    var showBar = S.enabled && (S.session || presence || canScore || S.links.length);
    // Part of the patient-info bar's one row (#947, .reading-bar in viewer.html, js/viewer/toolbar-overflow.js).
    document.body.classList.toggle("rb-inline", !!showBar);
    document.body.classList.toggle("rb-session", !!showBar && !!S.session);
    // ?rs= with no active session (reading off, an invalid id): the viewer gets its navbar back (#954).
    if (document.body.classList.contains("reading-chromeless") && !(S.enabled && S.session)) {
      document.body.classList.remove("embedded-viewer", "reading-chromeless");
    }
    if (!showBar) {
      $bar.empty();
      setNoticeHeight(0);
      return;
    }
    var active = !!S.session;
    syncReportClaim();
    var sign = signKindsNow();
    var st = buttonStates({ active: active, phase: S.phase, state: effectiveState(), caps: S.caps, busy: S.busy, sign: sign, reportRequired: S.reportRequired });
    var labels = markLabels(sign, S.reportRequired);

    var sla = S.wl ? slaText(S.wl.dueAt) : { text: "", level: "none" };
    var pr = S.wl ? priorityLabel(S.wl.priority) : "";
    var info = [];
    if (active) {
      var pos = positionText(S.positionLists);
      if (pos) info.push('<span class="rb-pos" title="Your reading session">' + esc(pos) + "</span>");
      // Unmistakable, on the row, at every width (with Take over and the notice below).
      if (S.phase === "other" && S.wl && S.wl.claim) info.push('<span class="rb-badge rb-claim-other" title="' + esc(claimedByText(S.wl.claim)) + '">' + esc((S.wl.claim.name || S.wl.claim.user || "Someone") + " reading") + "</span>");
      if (pr) info.push('<span class="rb-badge rb-prio-' + Number(S.wl.priority) + '" title="Priority">' + esc(pr) + "</span>");
      if (sla.text) info.push('<span class="rb-badge rb-sla-' + sla.level + '" title="Time to the report SLA">' + esc(sla.text) + "</span>");
      // The session position may leave the row when space is short (ToolbarOverflow): this title keeps it.
      if (S.wl) info.push('<span class="rb-state" title="' + esc("Study state" + (pos ? ". Your reading session: " + pos : "")) + '">' + esc(stateLabel(effectiveState())) + "</span>");
    }
    // #387: a critical result not yet closed (js/reporting/critical-ui.js) -> a badge that opens its record.
    if (root.SBCriticalUI && S.wl) info.push(root.SBCriticalUI.barBadgeHtml(S.wl, S.clientConfig));
    if (presence) info.push('<span class="rb-presence" title="' + esc(presence) + '"><span class="glyphicon glyphicon-user"></span> <span class="rb-presence-text">' + esc(presence) + "</span></span>");

    var html = '<div class="rb-row"><span class="rb-title"><span class="glyphicon glyphicon-list-alt"></span> ' + (active ? "Reading" : "Study") + "</span>" +
      '<span class="rb-info">' + info.join("") + "</span>";
    if (active) {
      html += '<span class="rb-actions">' +
        btn("final", "btn-primary", "ok", labels.final.label, labels.final.title, st.final) +
        iconBtn("prelim", "edit", labels.prelim.label, labels.prelim.title, st.prelim) +
        iconBtn("release", "log-out", "Release", "Release the claim, back to the worklist", st.release) +
        iconBtn("skip", "step-forward", "Skip", "Skip with a reason", st.skip) +
        iconBtn("hold", st.holdMode === "unhold" ? "play" : "pause", st.holdMode === "unhold" ? "Resume" : "Hold",
          st.holdMode === "unhold" ? "Take the study off hold" : "Put on hold with a reason", st.hold) +
        (st.claim ? btn("claim", "btn-warning", "hand-up", "Claim", "Claim this study", true) : "") +
        (st.takeover ? btn("takeover", "btn-warning", "transfer", "Take over", "Take the claim from the current reader", true) : "") +
        (canScore ? scoreBtn() : "") +
        btn("next", "btn-success", "forward", "Next", "Read next study (Ctrl/Cmd+])", st.next) +
        "</span>";
    } else if (canScore) {
      html += '<span class="rb-actions">' + scoreBtn() + "</span>";
    }
    html += '</div><div class="rb-notices">';
    if (S.links.length) {
      html += '<div class="rb-notice rb-links">' + linkedStudiesHtml(S.links, function (uid) { return buildNextUrl(window.location.search, uid, S.session || "", "viewer.html", S.group && S.group.org, "other").replace(/&rs=(?=&|$)/, ""); }, esc) + "</div>";
    }
    if (S.notice) html += '<div class="rb-notice rb-notice-' + S.noticeKind + '">' + S.notice + "</div>";
    if (active && S.phase === "other" && S.wl && S.wl.claim && !S.notice) html += '<div class="rb-notice rb-notice-warn">' + esc(claimedByText(S.wl.claim)) + ". Reading actions are off; you can still view.</div>";
    if (active && hasImagesAdded(S.wl)) html += '<div class="rb-notice rb-notice-warn">Images were added since you opened this study. <button type="button" class="btn btn-warning btn-xs" data-rb="reload">Reload series</button></div>';
    html += "</div>";
    $bar.html(html);
    var $notices = $bar.find(".rb-notices");
    setNoticeHeight($notices.children().length ? $notices.outerHeight() : 0);
  }

  // The Studies column makes room for the floating messages (#947, .rb-notices in viewer.html).
  function setNoticeHeight(px) {
    document.documentElement.style.setProperty("--rb-notice-h", Math.ceil(px) + "px");
  }

  function scoreBtn() {
    return btn("score", "btn-info", "star", "Score", "Peer review: score the reporting radiologist's read", true);
  }

  function btn(action, cls, icon, label, title, enabled) {
    return '<button type="button" class="btn ' + cls + ' btn-sm rb-btn" data-rb="' + action + '" title="' + esc(title) + '" aria-label="' + esc(label) + '"' + (enabled ? "" : " disabled") + '>' +
      '<span class="glyphicon glyphicon-' + icon + '"></span> <span class="rb-label">' + esc(label) + "</span></button>";
  }

  // Icon only on the row (#947, .rb-icon): the words are the title, the aria-label and the label in the More tools menu.
  function iconBtn(action, icon, label, title, enabled) {
    var tip = label + ": " + title;
    return '<button type="button" class="btn btn-default btn-sm rb-btn rb-icon" data-rb="' + action + '" title="' + esc(tip) + '" aria-label="' + esc(label) + '"' + (enabled ? "" : " disabled") + '>' +
      '<span class="glyphicon glyphicon-' + icon + '"></span> <span class="rb-label">' + esc(label) + "</span></button>";
  }

  function setNotice(html, kind) {
    S.notice = html || "";
    S.noticeKind = kind || "info";
  }

  function recomputePhase() {
    if (S.done) { S.phase = "done"; return; }
    if (!S.wl && S.phase === "loading") return;
    S.phase = ownershipOf(S.wl, S.me, S.claimLost, S.session);
  }

  // ----- modals (Bootstrap 3; never window.confirm/alert) -----

  function modal(id, title, bodyHtml, footerHtml) {
    $("#" + id).remove();
    var $m = $('<div class="modal fade" tabindex="-1" role="dialog" id="' + id + '"><div class="modal-dialog"><div class="modal-content">' +
      '<div class="modal-header"><button type="button" class="close" data-dismiss="modal">&times;</button><h4 class="modal-title">' + esc(title) + "</h4></div>" +
      '<div class="modal-body">' + bodyHtml + '</div><div class="modal-footer">' + footerHtml + "</div></div></div></div>");
    $("body").append($m);
    $m.on("hidden.bs.modal", function () { $m.remove(); });
    $m.modal("show");
    return $m;
  }

  // Reason prompt with quick reasons (Skip) or a single free-text box (Hold). cb(reason).
  function askReason(title, quick, cb) {
    var chips = quick.map(function (r) { return '<button type="button" class="btn btn-default btn-sm rb-quick" data-reason="' + esc(r) + '">' + esc(r) + "</button>"; }).join(" ");
    var body = (chips ? '<p class="rb-quick-row">' + chips + "</p>" : "") +
      '<div class="form-group"><label>' + (chips ? "Other reason" : "Reason") + '</label><input type="text" class="form-control rb-reason-input" maxlength="200" placeholder="Required"></div>' +
      '<div class="text-danger rb-reason-error" style="display:none">A reason is required.</div>';
    var $m = modal("rb-reason-modal", title, body,
      '<button type="button" class="btn btn-default" data-dismiss="modal">Cancel</button> <button type="button" class="btn btn-primary rb-reason-ok">OK</button>');
    function submit(reason) {
      reason = String(reason || "").trim();
      if (!reason) { $m.find(".rb-reason-error").show(); return; }
      $m.modal("hide");
      cb(reason);
    }
    $m.on("click", ".rb-quick", function () { submit($(this).data("reason")); });
    $m.on("click", ".rb-reason-ok", function () { submit($m.find(".rb-reason-input").val()); });
    $m.on("keydown", ".rb-reason-input", function (e) { if (e.key === "Enter") { e.preventDefault(); submit($(this).val()); } });
    $m.on("shown.bs.modal", function () { $m.find(".rb-reason-input").trigger("focus"); });
  }

  function confirmTakeover() {
    var c = S.wl && S.wl.claim;
    var $m = modal("rb-takeover-modal", "Take over this study?",
      "<p>" + esc(claimedByText(c) || "Someone else is reading this study") + ".</p><p>Their reading actions will be turned off and they will be told you took over.</p>",
      '<button type="button" class="btn btn-default" data-dismiss="modal">Cancel</button> <button type="button" class="btn btn-warning rb-takeover-ok">Take over</button>');
    $m.on("click", ".rb-takeover-ok", function () {
      $m.modal("hide");
      doTakeover();
    });
  }

  function openPeerScore() {
    var R = root.SBReading;
    var scores = (R && R.PEER_SCORES) || [];
    var radios = scores.map(function (sc, i) {
      return '<div class="radio"><label><input type="radio" name="rb-peer-score" value="' + esc(sc.code) + '"' + (i === 0 ? "" : "") + "> <strong>" + esc(sc.code) + "</strong> &mdash; " + esc(sc.label) + "</label></div>";
    }).join("");
    var $m = modal("rb-peer-modal", "Peer review", radios +
      '<div class="form-group"><label>Comment (optional)</label><textarea class="form-control rb-peer-comment" rows="3" maxlength="2000"></textarea></div>' +
      '<div class="text-danger rb-peer-error" style="display:none"></div>',
      '<button type="button" class="btn btn-default" data-dismiss="modal">Cancel</button> <button type="button" class="btn btn-primary rb-peer-ok">Submit score</button>');
    $m.on("keydown", ".rb-peer-comment", function (e) { e.stopPropagation(); });
    $m.on("click", ".rb-peer-ok", function () {
      var v = R.validatePeerScore($m.find("input[name=rb-peer-score]:checked").val(), $m.find(".rb-peer-comment").val());
      if (!v.ok) { $m.find(".rb-peer-error").text(v.error).show(); return; }
      var $ok = $(this).prop("disabled", true);
      var body = { score: v.score };
      if (v.comment) body.comment = v.comment;
      call("POST", studyPath("/peer-review"), body).then(function (res) {
        if (res.status !== 200) { $ok.prop("disabled", false); $m.find(".rb-peer-error").text(errText(res)).show(); return; }
        $m.modal("hide");
        setNotice("Peer review recorded.", "success");
        var next = new URLSearchParams(window.location.search).get("pr") === "1" && S.session;
        refreshStudy().then(function () { if (next) goNext({}); else render(); });
      });
    });
  }

  function linkedNotice(res) {
    var R = root.SBReading;
    if (!R || !res || !res.body || !res.body.linked) return "";
    return R.skippedLinkedText(res.body.linked, function (uid) {
      var l = S.links.filter(function (x) { return x.uid === uid; })[0];
      return l ? l.description || l.modality : "";
    });
  }

  // ----- actions -----

  function setBusy(v) { S.busy = v; render(); }

  function failure(res, what) {
    if (res && res.status === 409 && res.body && res.body.error === "report_required") {
      setNotice(esc(REPORT_REQUIRED_TEXT), "warn");
      if (S.report && typeof S.report.show === "function") {
        try { S.report.show(); } catch (e) { /* the notice says it */ }
      }
      render();
      return;
    }
    setNotice(esc(what + ": " + errText(res)), "danger");
    if (res && res.status === 409) refreshStudy();
    render();
  }

  function refreshStudy() {
    return call("GET", studyPath()).then(function (res) {
      if (res.status === 200 && res.body) {
        S.wl = res.body.wl || null;
        S.links = Array.isArray(res.body.links) ? res.body.links : [];
        S.reportRequired = res.body.reportRequired === true;
        if (S.phase !== "loading" || S.wl) recomputePhase();
        render();
      }
      return res;
    });
  }

  function refreshPosition() {
    if (!S.session) return Promise.resolve();
    var path = S.group
      ? "/reading/groups/" + encodeURIComponent(S.group.group) + "/session/" + encodeURIComponent(S.session) + "/counts"
      : "/reading/session/" + encodeURIComponent(S.session) + "/counts";
    return call("GET", path, undefined, !!S.group).then(function (res) {
      if (res.status === 200 && res.body) { S.positionLists = res.body.lists || []; render(); }
    });
  }

  function refreshPresence() {
    return call("GET", "/reading/presence?uids=" + encodeURIComponent(S.uid)).then(function (res) {
      if (res.status === 200 && res.body) { S.presence = res.body[S.uid] || []; render(); }
    });
  }

  function doClaim() {
    setBusy(true);
    return call("POST", studyPath("/claim"), { session: S.session }).then(function (res) {
      S.busy = false;
      if (res.status === 200) {
        S.claimLost = false; setNotice("");
        var skippedTxt = linkedNotice(res);
        return refreshStudy().then(function () { if (skippedTxt) { setNotice(esc(skippedTxt), "warn"); render(); } });
      }
      if (res.status === 409 && res.body) {
        S.claimLost = false; setNotice("");
        return refreshStudy();
      }
      failure(res, "Could not claim the study");
    });
  }

  function doTakeover() {
    setBusy(true);
    call("POST", studyPath("/takeover"), { confirm: true, session: S.session }).then(function (res) {
      S.busy = false;
      if (res.status === 200) { S.claimLost = false; setNotice(""); return refreshStudy(); }
      failure(res, "Could not take over");
    });
  }

  // Run a state-changing call, then (optionally) go on to the next study.
  function act(path, data, what, thenNext, beforeMoving) {
    setBusy(true);
    return call("POST", studyPath(path), data).then(function (res) {
      if (res.status < 200 || res.status >= 300) { S.busy = false; failure(res, what); return false; }
      return (beforeMoving ? beforeMoving() : Promise.resolve()).then(function () { return afterAct(res, thenNext); });
    });
  }

  function afterAct(res, thenNext) {
    // Some linked studies were not covered (someone else holds them, ...): stay, show which, let the reader decide.
    var skippedTxt = linkedNotice(res);
    if (skippedTxt) {
      return refreshStudy().then(function () { S.busy = false; setNotice(esc(skippedTxt), "warn"); render(); return true; });
    }
    if (thenNext) return goNext({});
    return refreshStudy().then(function () { S.busy = false; render(); return true; });
  }

  // Mark final/prelim without a report saves the results like a sign does (#881): the measurements and key images go into the
  // study before the page moves on. Never holds up the read: a failure stays on the working set's status line.
  function storeResults() {
    var W = typeof SBStudyWorkspace !== "undefined" ? SBStudyWorkspace : null; // eslint-disable-line no-undef
    if (!W || !W.isActive() || !W.status().canStore) return Promise.resolve();
    return W.saveToStudy().then(null, function () {});
  }

  function markState(to) {
    var kind = to === "final" ? "final" : "prelim";
    if (!buttonStates(ctx())[kind]) return;
    // Sign through the editor when it has content (13.2): the server writes the version and moves the reading state
    // (claim released); then on to the next study, as after a Mark.
    if (signKindsNow()[kind]) {
      setBusy(true);
      Promise.resolve(S.report.sign(kind)).then(function (r) {
        S.busy = false;
        if (r && r.ok) {
          setNotice("");
          return goNext({});
        }
        // Cancelled in the confirmation, or refused (the editor says why): stay.
        render();
      }, function () {
        S.busy = false;
        render();
      });
      return;
    }
    act("/state", { to: to }, "Could not mark " + (to === "final" ? "final" : "preliminary"), true, storeResults);
  }

  function ctx() {
    return { active: !!S.session, phase: S.phase, state: effectiveState(), caps: S.caps, busy: S.busy, sign: signKindsNow(), reportRequired: S.reportRequired };
  }

  function doRelease() {
    if (!buttonStates(ctx()).release) return;
    setBusy(true);
    call("POST", studyPath("/release"), {}).then(function (res) {
      S.busy = false;
      if (res.status !== 200) return failure(res, "Could not release");
      S.claimLost = false;
      var skippedTxt = linkedNotice(res);
      setNotice('Released. <a href="index.html" class="alert-link">Back to the worklist</a>' + (skippedTxt ? "<br>" + esc(skippedTxt) : ""), skippedTxt ? "warn" : "info");
      refreshStudy();
    });
  }

  function doSkip() {
    if (!buttonStates(ctx()).skip) return;
    askReason("Skip this study", SKIP_REASONS.concat([]), function (reason) { goNext({ skip: S.uid, reason: reason }); });
  }

  function doHold() {
    var st = buttonStates(ctx());
    if (!st.hold) return;
    if (st.holdMode === "unhold") { act("/unhold", {}, "Could not resume", false).then(function () { refreshStudy(); }); return; }
    askReason("Put on hold", [], function (reason) { act("/hold", { reason: reason }, "Could not hold", true); });
  }

  function doNext() {
    if (!buttonStates(ctx()).next) return;
    // Without marking: when I hold the claim, hand it back through the skip path so Read next does
    // not simply return this same study (it is de-prioritised for me for a few minutes).
    goNext(S.phase === "mine" ? { skip: S.uid, reason: "Read next" } : {});
  }

  // POST /reading/next and move on.
  function goNext(extra) {
    setBusy(true);
    var req = nextRequest(S.group, S.session, extra);
    return call("POST", req.path, req.body, req.home).then(function (res) {
      if (res.status === 204) {
        S.busy = false; S.done = true; S.phase = "done"; S.wl = null;
        setNotice('Nothing left to read. <a href="index.html" class="alert-link">Back to the worklist</a>', "success");
        render();
        return true;
      }
      if (res.status !== 200 || !res.body || !res.body.studyUid) {
        S.busy = false; failure(res, "Could not get the next study"); return false;
      }
      openStudy(res.body.studyUid, res.body.org);
      return true;
    });
  }

  function openStudy(nextUid, org) {
    if (S.group && org && root.SBReading) root.SBReading.groupSetCurrent(org); // the next page reads its org token from this tab's store
    window.location.assign(buildNextUrl(window.location.search, nextUid, S.session, "viewer.html", S.group ? org || S.group.org : undefined, "read_next"));
  }

  function reloadSeries() {
    // Nothing in StudyStore re-fetches a loaded study's series list, so reload the page; rs stays in the URL
    // and the claim is renewed by the same user (renewed:true), not reset.
    window.location.assign(buildReloadUrl(window.location.search, "viewer.html"));
  }

  // ----- heartbeat / polling -----

  function tick(opts) {
    if (S.tickInFlight || document.hidden) return Promise.resolve();
    S.tickInFlight = true;
    var jobs = [];
    // While the live socket is healthy it delivers study/presence/count changes; the poll is then only a
    // slow safety net (every 4th tick) besides the heartbeat, which must keep running.
    var full = !(S.live && S.live.isHealthy()) || ++S.tickN % 4 === 0;
    if (S.session) {
      if (S.phase === "mine") {
        jobs.push(call("POST", studyPath("/heartbeat"), { session: S.session }).then(function (res) {
          if (res.status === 409) {
            S.claimLost = true;
            var holder = res.body && res.body.claim;
            // Back from a hidden tab with nobody else on it: quietly re-claim once.
            if (!holder && opts && opts.reclaim) return doClaim().then(function () { return refreshStudy(); });
            return refreshStudy().then(function () {
              setNotice(esc(claimLossMessage(holder)) + ". Reading actions are off; you can still view.", "warn");
              render();
            });
          }
          return full ? refreshStudy() : null;
        }));
      } else if (full && (S.phase === "free" || S.phase === "other" || S.phase === "lost")) {
        jobs.push(refreshStudy());
      }
      if (full) jobs.push(refreshPosition());
    } else {
      jobs.push(call("POST", "/reading/presence", { uid: S.uid, mode: "viewing" }));
    }
    if (full) jobs.push(refreshPresence());
    return Promise.all(jobs).catch(function () {}).then(function () { S.tickInFlight = false; });
  }

  function schedule() {
    if (S.timer) clearInterval(S.timer);
    S.timer = setInterval(function () { tick(); }, Math.max(5, S.heartbeatSec) * 1000);
    // SLA text is relative to now: repaint once a minute without any request.
    if (S.slaTimer) clearInterval(S.slaTimer);
    S.slaTimer = setInterval(function () { if (!document.hidden && S.wl) render(); }, 60000);
  }

  // ----- live updates (SBReading.live, /v1/ws/reading) -----
  // Optional: needs js/reading.js. Everything the socket delivers is also reachable by the polling in tick(),
  // so a missing or dead socket only costs latency.
  function connectLive() {
    var R = root.SBReading;
    if (!R || !R.live || typeof WebSocket === "undefined") return;
    var live = R.live;
    S.live = live;
    live.on("study", function (msg) {
      if (msg.uid !== S.uid) return;
      S.wl = msg.wl || null;
      var r = applyLiveStudy({ phase: S.phase, claimLost: S.claimLost }, S.wl, S.me, S.session);
      S.claimLost = r.claimLost;
      if (S.phase !== "loading" || S.wl) S.phase = S.done ? "done" : r.phase;
      if (r.notice) setNotice(esc(r.notice), "warn");
      render();
    });
    live.on("presence", function (msg) {
      if (msg.uid !== S.uid) return;
      S.presence = msg.entries || [];
      render();
    });
    live.on("counts", function (msg) {
      if (!S.session) return;
      S.positionLists = msg.lists || [];
      render();
    });
    live.on("resync", function () {
      refreshStudy();
      refreshPresence();
    });
    if (S.session) live.subscribe(S.session);
    live.watch([S.uid]);
    live.start();
  }

  // ----- init -----

  function init(opts) {
    if (S.inited) return;
    S.inited = true;
    var cfg = (opts && opts.config) || (typeof clientConfig !== "undefined" ? clientConfig : null);
    var reading = cfg && cfg.Reading;
    if (!reading || !reading.enabled) return;
    var uid = (opts && opts.studyUid) || "";
    if (!uid) return;
    S.enabled = true;
    S.cfg = reading;
    S.clientConfig = cfg;
    S.caps = reading.capabilities || {};
    S.heartbeatSec = Number(reading.heartbeatSec) || 30;
    S.uid = uid;
    S.me = meUsername();
    S.session = parseSessionId(window.location.search);
    S.group = window.__sbGroup ? parseGroupParams(window.location.search) : null;
    if (S.group && !S.group.org) S.group.org = String(window.__sbGroup.org || "");
    S.phase = S.session ? "loading" : "off";
    if (!$("#reading-bar").length) return;
    render();
    connectLive();

    $("#reading-bar").on("click", "[data-rb]", function () {
      var a = $(this).data("rb");
      if (this.disabled) return;
      if (a === "final") markState("final");
      else if (a === "prelim") markState("preliminary");
      else if (a === "release") doRelease();
      else if (a === "skip") doSkip();
      else if (a === "hold") doHold();
      else if (a === "next") doNext();
      else if (a === "claim") doClaim();
      else if (a === "takeover") confirmTakeover();
      else if (a === "reload") reloadSeries();
      else if (a === "score") openPeerScore();
      else if (a === "critical" && root.SBCriticalUI) root.SBCriticalUI.openDialog({ study: S.uid, config: S.clientConfig });
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) tick({ reclaim: true });
    });
    schedule();

    // No session: presence only, but the study's peer-review state and links are still worth showing.
    if (!S.session) { tick(); refreshStudy(); return; }
    // Session mode: look at the study first, then claim it if it is up for grabs.
    refreshStudy().then(function (res) {
      if (res.status === 200) {
        var wl = S.wl;
        var state = effectiveState();
        S.phase = ownershipOf(wl, S.me, false, S.session);
        if (S.phase === "free" && wl && CLAIMABLE_STATES.indexOf(state) !== -1 && S.caps.canClaim !== false) return doClaim();
        render();
      } else {
        S.phase = "free";
        setNotice(esc("Could not load the reading state: " + errText(res)), "danger");
        render();
      }
    }).then(function () { return Promise.all([refreshPosition(), refreshPresence()]); });
  }

  /** Called by ViewportGrid's keydown handler; true when it consumed the key. */
  function handleHotkey(event) {
    if (!S.session || !S.enabled) return false;
    if ($(".modal.in").length) return false;
    var a = hotkeyAction(event);
    if (!a) return false;
    event.preventDefault();
    if (a === "final") markState("final");
    else if (a === "prelim") markState("preliminary");
    else if (a === "next") doNext();
    return true;
  }

  // The report bridge (js/viewer/viewer-reporting.js): {signKinds() -> {final, prelim}, sign(kind) -> Promise<{ok}>,
  // setReadOnly(ro, {by, reason}), claimed(), show()}.
  function setReport(bridge) {
    S.report = bridge || null;
    S.reportPhase = null;
    if (S.inited) render();
  }

  // The editor's content changed between empty and not: the button labels follow.
  function reportChanged() {
    if (S.inited && S.enabled) render();
  }

  // After a sign in the editor itself: the reading state moved on the server.
  function refresh() {
    if (S.inited && S.enabled && S.uid) refreshStudy();
  }

  api.init = init;
  api.setReport = setReport;
  api.reportChanged = reportChanged;
  api.refresh = refresh;
  api.handleHotkey = handleHotkey;
  api.isActive = function () { return !!(S.enabled && S.session); };
  root.ReadingBar = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
