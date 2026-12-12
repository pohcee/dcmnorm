// Reading worklist client (#385): window.SBReading.
//
//   - pure helpers (node-testable, test/reading.test.js): the private reading block of a QIDO row,
//     SLA countdown text/level, labels/icons, presence summaries, STAT-alert detection;
//   - an API client for /v1/reading/* and /v1/worklists* (shapes: see the reading API doc in the
//     task spec / docs/reading-worklist.md);
//   - session state: the reading session id in sessionStorage, count polling (30 s + on focus; 120 s while
//     the live socket is healthy);
//   - SBReading.live: the /ws/reading WebSocket (live row diffs, counts, presence, STAT; docs/reading-worklist.md
//     section 11). Polling stays the fallback and the source of truth: a dead socket just means the 30 s polling.
//
// Plain browser global loaded with <script src="../js/reading.js"> after utils.js (which provides
// getApiHost / getStoredBearerToken / removeAccessToken); also `module.exports` for node tests.
// The API helper deliberately does not use utils.js's request(): that throws away the body of a
// 409 (the current claim holder), treats 204 as text, and alert()s on a 500.

(function (root) {
  "use strict";

  // ---------------------------------------------------------------------------------------------
  // Pure helpers
  // ---------------------------------------------------------------------------------------------

  var STATE_LABELS = {
    scheduled: "Scheduled",
    arriving: "Arriving",
    unread: "Unread",
    in_progress: "Reading",
    preliminary: "Preliminary",
    final: "Final",
    addended: "Addended",
    on_hold: "On hold",
    not_reading: "Not reading",
  };
  // Bootstrap 3 glyphicons (the portal has no icon font beyond those and font-awesome 5.0.6 CSS).
  var STATE_ICONS = {
    scheduled: "glyphicon-calendar",
    arriving: "glyphicon-refresh",
    unread: "glyphicon-file",
    in_progress: "glyphicon-eye-open",
    preliminary: "glyphicon-pencil",
    final: "glyphicon-ok",
    addended: "glyphicon-plus-sign",
    on_hold: "glyphicon-pause",
    not_reading: "glyphicon-ban-circle",
  };
  var PRIORITY_LABELS = ["STAT", "Urgent", "Routine", "Low"];
  var REPORT_LABELS = { NONE: "No report", P: "Preliminary report", F: "Final report", C: "Corrected report", X: "Cancelled report" };
  var FLAG_LABELS = {
    ai_critical: "AI: critical finding",
    critical_result_pending: "Critical result pending",
    critical_result_overdue: "Critical result overdue",
    peer_review: "Peer review",
    images_added: "Images added",
  };

  function firstValue(el) {
    if (!el || !Array.isArray(el.Value) || !el.Value.length) return undefined;
    return el.Value[0];
  }
  function allValues(el) {
    if (!el || !Array.isArray(el.Value)) return [];
    return el.Value.filter(function (v) {
      return v !== null && v !== undefined && v !== "";
    }).map(String);
  }
  function pnText(v) {
    if (v && typeof v === "object") return v.Alphabetic !== undefined ? String(v.Alphabetic) : "";
    return v === undefined || v === null ? "" : String(v);
  }

  // DICOM DT (YYYY[MM[DD[HH[MM[SS[.F{1,6}]]]]]][+/-ZZXX]) -> epoch ms. No offset means UTC (the
  // server always writes +0000). Returns null for anything unparseable.
  function parseDicomDT(value) {
    if (value === undefined || value === null) return null;
    var m = /^(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:\.(\d{1,6}))?([+-]\d{4})?$/.exec(String(value).trim());
    if (!m) return null;
    var ms = m[7] ? Math.round(Number("0." + m[7]) * 1000) : 0;
    var t = Date.UTC(Number(m[1]), Number(m[2] || 1) - 1, Number(m[3] || 1), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0), ms);
    if (!Number.isFinite(t)) return null;
    if (m[8]) {
      var sign = m[8][0] === "-" ? -1 : 1;
      t -= sign * (Number(m[8].slice(1, 3)) * 60 + Number(m[8].slice(3, 5))) * 60000;
    }
    return t;
  }

  // The private SAFEBRIDGE reading block of one DICOM JSON study (api-server QIDO) -> a plain
  // object. `state` is lower-case ("in_progress", "arriving", ...) or null when the study has no
  // reading state (not tracked yet / reading disabled). Dates are epoch ms (or null).
  function readingFromDicomJson(obj) {
    obj = obj || {};
    var stateRaw = firstValue(obj["00991010"]);
    var priority = firstValue(obj["00991011"]);
    var claimUser = firstValue(obj["00991015"]);
    var leaseUntil = parseDicomDT(firstValue(obj["00991017"]));
    var rev = firstValue(obj["0099101D"]);
    var report = firstValue(obj["00991019"]);
    return {
      state: stateRaw === undefined ? null : String(stateRaw).toLowerCase(),
      priority: priority === undefined ? null : Number(priority),
      arrivedAt: parseDicomDT(firstValue(obj["00991012"])),
      stableAt: parseDicomDT(firstValue(obj["00991013"])),
      dueAt: parseDicomDT(firstValue(obj["00991014"])),
      claim: claimUser
        ? { user: String(claimUser), name: pnText(firstValue(obj["00991016"])) || String(claimUser), leaseUntil: leaseUntil }
        : null,
      assignedTo: firstValue(obj["00991018"]) ? String(firstValue(obj["00991018"])) : null,
      reportStatus: report === undefined ? null : String(report).toUpperCase(),
      flags: allValues(obj["0099101A"]),
      subspecialty: allValues(obj["0099101B"]),
      org: firstValue(obj["0099101C"]) ? String(firstValue(obj["0099101C"])) : null,
      rev: rev === undefined ? null : Number(rev),
      priorCount: Number(firstValue(obj["0099101E"])) || 0,
      notesCount: Number(firstValue(obj["0099101F"])) || 0,
      linkGroup: firstValue(obj["00991021"]) ? String(firstValue(obj["00991021"])) : null,
    };
  }

  // Compact countdown: "23m", "1h05m", "2d3h"; negative once overdue ("-1h05m"). Under a minute
  // reads "0m" / "-0m" (an overdue study is never shown as "0m" without the sign).
  function formatDuration(ms) {
    var neg = ms < 0;
    var min = Math.floor(Math.abs(ms) / 60000);
    var text;
    if (min >= 2880) text = Math.floor(min / 1440) + "d" + Math.floor((min % 1440) / 60) + "h";
    else if (min >= 60) text = Math.floor(min / 60) + "h" + String(min % 60).padStart(2, "0") + "m";
    else text = min + "m";
    return (neg ? "-" : "") + text;
  }

  // SLA state of one study. dueAt/arrivedAt/now: epoch ms or Date (or ISO string). null when there
  // is no target. level: overdue (past due), warn (>= 75% of the allowed time used), ok.
  function slaInfo(dueAt, arrivedAt, now) {
    var due = toMs(dueAt);
    if (due === null) return null;
    var t = toMs(now);
    if (t === null) t = Date.now();
    var arrived = toMs(arrivedAt);
    var remaining = due - t;
    var level = "ok";
    if (remaining < 0) level = "overdue";
    else if (arrived !== null && due > arrived && (t - arrived) / (due - arrived) >= 0.75) level = "warn";
    return { text: formatDuration(remaining), level: level, remainingMs: remaining };
  }

  function toMs(v) {
    if (v === undefined || v === null || v === "") return null;
    if (v instanceof Date) return v.getTime();
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    var t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }

  function priorityLabel(p) {
    return PRIORITY_LABELS[p] || "";
  }
  function stateLabel(state) {
    return STATE_LABELS[state] || (state ? String(state) : "");
  }
  function stateIcon(state) {
    return STATE_ICONS[state] || "glyphicon-question-sign";
  }
  function reportLabel(status) {
    return REPORT_LABELS[status] || "";
  }
  function flagLabel(flag) {
    return FLAG_LABELS[flag] || String(flag).replace(/_/g, " ");
  }

  function same(a, b) {
    return !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
  }

  // "Dana Lee" / "Lee^Dana" / "dlee" -> "DL" / "LD" / "D". Two letters at most.
  function initials(name) {
    var s = String(name || "").trim();
    if (!s) return "?";
    var parts = s.split(/[\s^,._-]+/).filter(Boolean);
    if (parts.length === 1) return parts[0].slice(0, parts[0] === parts[0].toUpperCase() ? 2 : 1).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  // entries: [{user, name, mode: "reading"|"viewing"}] (GET /reading/presence, includes me).
  // -> { text: "DL reading · KP viewing", items: [{user, name, initials, mode, me}] }, readers first,
  // each user once (reading wins over viewing).
  function presenceSummary(entries, me) {
    var byUser = {};
    var order = [];
    (entries || []).forEach(function (e) {
      if (!e || !e.user) return;
      var prev = byUser[e.user];
      if (!prev) {
        byUser[e.user] = { user: e.user, name: e.name || e.user, initials: initials(e.name || e.user), mode: e.mode === "reading" ? "reading" : "viewing", me: same(e.user, me) };
        order.push(e.user);
      } else if (e.mode === "reading") {
        prev.mode = "reading";
      }
    });
    var items = order.map(function (u) {
      return byUser[u];
    });
    items.sort(function (a, b) {
      return (a.mode === b.mode ? 0 : a.mode === "reading" ? -1 : 1);
    });
    return {
      items: items,
      text: items
        .map(function (i) {
          return i.initials + " " + i.mode;
        })
        .join(" · "),
    };
  }

  // Which lists got new STAT studies between two polls? prev: {listId: statCount}, lists: the
  // counts answer's `lists`. Returns the lists (as given) whose `stat` went up, only for ids already
  // in `prev` (the first poll just records a baseline).
  function newStatLists(prev, lists) {
    return (lists || []).filter(function (l) {
      return prev && Object.prototype.hasOwnProperty.call(prev, l.id) && Number(l.stat) > Number(prev[l.id]);
    });
  }

  // alerts.newStat is "off"|"sound"|"desktop"|"sound+desktop".
  function alertModes(newStat) {
    var s = String(newStat || "off");
    return { sound: /sound/.test(s), desktop: /desktop/.test(s) };
  }

  // Viewer URL for a study opened from a reading session (rs may be empty).
  // extra (optional): { rg: reading group id, ro: the study's org (group mode: the viewer picks that org's
  // token from this tab's sessionStorage - tokens are NEVER in the URL, #407), pr: 1 when opened from the
  // peer review list (the viewer then moves on after a score), src: how it was opened - worklist | reading_list |
  // read_next | other, viewer session metrics' open_source (js/viewer/viewer-metrics.js, #868) }.
  function viewerUrl(studyUid, rs, t0, extra) {
    var u = "viewer.html?studyinstanceuid=" + encodeURIComponent(studyUid);
    if (rs) u += "&rs=" + encodeURIComponent(rs);
    if (t0) u += "&t0=" + t0;
    if (extra) {
      if (extra.rg) u += "&rg=" + encodeURIComponent(extra.rg);
      if (extra.ro) u += "&ro=" + encodeURIComponent(extra.ro);
      if (extra.pr) u += "&pr=1";
      if (extra.src) u += "&src=" + encodeURIComponent(extra.src);
    }
    return u;
  }

  // ---- peer review (RADPEER-style, phase 3) ----
  var PEER_SCORES = [
    { code: "1", label: "Concur with interpretation" },
    { code: "2a", label: "Minor discrepancy, unlikely to be clinically significant" },
    { code: "2b", label: "Minor discrepancy, likely to be clinically significant" },
    { code: "3a", label: "Major discrepancy, unlikely to be clinically significant" },
    { code: "3b", label: "Major discrepancy, likely to be clinically significant" },
  ];
  var PEER_COMMENT_MAX = 2000;
  function peerScoreLabel(code) {
    var f = PEER_SCORES.filter(function (s) {
      return s.code === String(code);
    })[0];
    return f ? f.label : "";
  }
  // -> { ok, score, comment, error }; the server re-validates (400 on the same rules).
  function validatePeerScore(score, comment) {
    var sc = score === undefined || score === null ? "" : String(score).trim().toLowerCase();
    if (!peerScoreLabel(sc)) return { ok: false, error: "Choose a score." };
    var c = comment === undefined || comment === null ? "" : String(comment).trim();
    if (c.length > PEER_COMMENT_MAX) return { ok: false, error: "The comment is limited to " + PEER_COMMENT_MAX + " characters." };
    return { ok: true, score: sc, comment: c || undefined };
  }
  // wl: the effective view of the study (peerReview is {state} for non-admins). A reviewer scores a
  // pending study that is not their own read; the server enforces excludeSelf, this only hides the button.
  function canPeerReview(wl, me, caps, excludeSelf) {
    if (!wl || !wl.peerReview || wl.peerReview.state !== "pending") return false;
    if (caps && caps.canMarkRead === false) return false;
    if (excludeSelf !== false && me && (same(wl.finalBy, me) || same(wl.peerReview.author, me))) return false;
    return true;
  }

  // "3 of 20 (15%)"; "" when there is nothing to rate.
  function peerRateText(part, total) {
    if (!total) return "";
    return part + " of " + total + " (" + Math.round((part / total) * 100) + "%)";
  }

  // ---- linked studies (phase 2) ----
  // n = number of OTHER studies in the group when known.
  function linkTooltip(n) {
    if (!n) return "Read together with other studies";
    return "Read together with " + n + (n === 1 ? " study" : " studies");
  }
  // links: GET /reading/studies/:uid `links` -> "Linked: 2 more studies (CT ABD, CT CHEST)".
  function linkLabel(l) {
    return String((l && (l.description || l.modality)) || (l && l.uid) || "study");
  }
  function linkSummaryText(links) {
    if (!Array.isArray(links) || !links.length) return "";
    return "Linked: " + links.length + " more stud" + (links.length === 1 ? "y" : "ies") + " (" + links.map(linkLabel).join(", ") + ")";
  }
  // linked: the `linked` block of a claim/release/state/hold/skip answer; labelFor(uid) -> description.
  function skippedLinkedText(linked, labelFor) {
    var sk = linked && Array.isArray(linked.skipped) ? linked.skipped : [];
    if (!sk.length) return "";
    var parts = sk.map(function (s) {
      return ((labelFor && labelFor(s.uid)) || s.uid) + (s.reason ? " (" + s.reason + ")" : "");
    });
    return "Not applied to " + sk.length + " linked stud" + (sk.length === 1 ? "y" : "ies") + ": " + parts.join("; ");
  }
  // Other rows of the same patient as `uid` among the loaded rows (study rows from dicomJsonToStudyRow:
  // T0020000D uid, T00100020 patient id, T00100030 dob). Same rule as the server: PatientID exact, DOB
  // too when both carry one.
  function linkCandidates(rows, uid) {
    var me = (rows || []).filter(function (r) {
      return r && r.T0020000D === uid;
    })[0];
    if (!me || !me.T00100020) return [];
    return rows.filter(function (r) {
      if (!r || r.T0020000D === uid || r.T00100020 !== me.T00100020) return false;
      return !(me.T00100030 && r.T00100030 && me.T00100030 !== r.T00100030);
    });
  }

  // ---- reading groups: per-org tokens ----
  function jwtExp(token) {
    try {
      var part = String(token).split(".")[1];
      var json = typeof atob === "function" ? atob(part.replace(/-/g, "+").replace(/_/g, "/")) : Buffer.from(part, "base64").toString();
      var exp = JSON.parse(json).exp;
      return Number.isFinite(exp) ? exp : null;
    } catch (e) {
      return null;
    }
  }
  // tokens: { orgId: token } (orgs are lower case 8-char ids).
  function tokenForOrg(tokens, org) {
    return (tokens && org && tokens[String(org).toLowerCase()]) || null;
  }
  // "Client org" cell text: the display name when known (names: {org: name}), else the id.
  function orgLabel(org, names) {
    if (!org) return "";
    return (names && names[String(org).toLowerCase()]) || String(org);
  }
  // Is any token expired or about to be (within skewSec)?
  function tokensStale(tokens, nowMs, skewSec) {
    var skew = (skewSec === undefined ? 60 : skewSec) * 1000;
    var keys = Object.keys(tokens || {});
    if (!keys.length) return true;
    return keys.some(function (k) {
      var exp = jwtExp(tokens[k]);
      return exp !== null && exp * 1000 - skew <= nowMs;
    });
  }
  // What the viewer needs to run as a group reader, from its URL and this tab's group store (raw JSON
  // string). null when not in group mode or the store/token is missing.
  function groupViewerContext(search, rawStore, nowMs) {
    var q = new URLSearchParams(search || "");
    var rg = q.get("rg") || "";
    if (!/^[0-9a-f]{24}$/i.test(rg)) return null;
    var v;
    try {
      v = rawStore ? JSON.parse(rawStore) : null;
    } catch (e) {
      v = null;
    }
    if (!v || v.group !== rg || !v.tokens) return null;
    var org = String(q.get("ro") || v.current || "").toLowerCase();
    var token = tokenForOrg(v.tokens, org);
    if (!token) return null;
    var exp = jwtExp(token);
    return { group: rg, org: org, token: token, tokens: v.tokens, session: v.session || "", expired: exp !== null && exp * 1000 <= (nowMs || Date.now()) };
  }


  // Capability gating of the per-row actions. caps: Reading.capabilities; me: username;
  // r: readingFromDicomJson(...) of the row; now: epoch ms. Returns the list of action ids.
  function rowActions(caps, me, r, now) {
    caps = caps || {};
    var out = [];
    if (!r || !r.state) return out;
    now = now || Date.now();
    var live = !!(r.claim && (r.claim.leaseUntil === null || r.claim.leaseUntil > now));
    var mine = live && same(r.claim.user, me);
    var closed = r.state === "final" || r.state === "addended";
    if (caps.canClaim !== false) {
      if (mine) out.push("release");
      else if (live) out.push("takeover");
      else if (r.state !== "on_hold" && r.state !== "not_reading" && r.state !== "scheduled" && !closed) out.push("claim");
    }
    if (caps.canMarkRead !== false) {
      if (r.state !== "preliminary" && !closed) out.push("prelim");
      if (!closed) out.push("final");
    }
    if (caps.canReopen && closed) out.push("reopen");
    if (caps.canHold !== false) out.push(r.state === "on_hold" ? "unhold" : "hold");
    if (caps.canAssign) {
      out.push("assign");
      out.push("priority");
    }
    // Peer review (phase 3): a row flagged peer_review can be scored by a reader (the server refuses
    // the author's own read when excludeSelf is on).
    if (caps.canMarkRead !== false && (r.flags || []).indexOf("peer_review") !== -1) out.push("peer");
    // Linked studies (phase 2): the reader holding the study or a lead may link / unlink.
    if (caps.canAssign || mine) out.push(r.linkGroup ? "unlink" : "link");
    out.push("notes", "history");
    return out;
  }

  // The study row shape (readingFromDicomJson) from a live `study` push: wl = the effective view the
  // server sends (the same object GET /reading/studies/:uid returns as `wl`), report = QIDO 00991019
  // value. Fields the push does not carry (stableAt, org) are kept from `prev`.
  function readingFromWl(wl, report, prev) {
    prev = prev || {};
    if (!wl) {
      return Object.assign({}, prev, { state: null, claim: null });
    }
    var claim = null;
    if (wl.claim && wl.claimLive !== false) {
      var lease = toMs(wl.claim.leaseUntil);
      if (lease === null || lease > Date.now()) {
        claim = { user: String(wl.claim.user), name: wl.claim.name || String(wl.claim.user), leaseUntil: lease };
      }
    }
    return {
      state: String(wl.effectiveState || wl.state || "").toLowerCase() || null,
      priority: wl.priority === undefined || wl.priority === null ? null : Number(wl.priority),
      arrivedAt: toMs(wl.arrivedAt),
      stableAt: prev.stableAt === undefined ? null : prev.stableAt,
      dueAt: toMs(wl.dueAt),
      claim: claim,
      assignedTo: wl.assignedTo && wl.assignedTo.user ? String(wl.assignedTo.user) : null,
      reportStatus: report ? String(report).toUpperCase() : prev.reportStatus === undefined ? null : prev.reportStatus,
      flags: Array.isArray(wl.flags) ? wl.flags.slice() : [],
      subspecialty: Array.isArray(wl.subspecialty) ? wl.subspecialty.slice() : [],
      org: prev.org === undefined ? null : prev.org,
      rev: wl.rev === undefined || wl.rev === null ? null : Number(wl.rev),
      priorCount: Number(wl.priorCount) || 0,
      notesCount: Number(wl.notesCount) || 0,
      linkGroup: wl.linkGroup ? String(wl.linkGroup) : null,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Live socket (/ws/reading)
  // ---------------------------------------------------------------------------------------------

  var LIVE_BACKOFF_MIN = 1000;
  var LIVE_BACKOFF_MAX = 30000;
  var LIVE_PING_MS = 20000;
  var LIVE_DEAD_MS = 70000;
  var LIVE_MAX_WATCH = 200;
  // The server closes a socket whose session ended (revoked, expired, user disabled; #407) with this code, and an
  // upgrade with such a token too: final, no reconnect.
  var LIVE_SESSION_ENDED_CODE = 4401;
  var POLL_MS_LIVE = 120000;

  // Reconnect delay for the nth consecutive failure (0-based): 1 s doubling to 30 s, +-20% jitter so a
  // restarted api-server is not hit by every reader at the same instant. rand in [0,1).
  function liveBackoffMs(attempt, rand) {
    var base = Math.min(LIVE_BACKOFF_MAX, LIVE_BACKOFF_MIN * Math.pow(2, Math.max(0, attempt)));
    var r = rand === undefined ? Math.random() : rand;
    return Math.round(base * (0.8 + 0.4 * r));
  }

  // https://host/api/v1 -> wss://host/api/v1/ws/reading?token=...  (browsers cannot set headers on a
  // WebSocket, so the session token rides in the URL, as for the render socket).
  function liveWsUrl(apiHost, token) {
    if (!apiHost || !token) return null;
    return String(apiHost).replace(/\/+$/, "").replace(/^http/i, "ws") + "/ws/reading?token=" + encodeURIComponent(token);
  }

  // Parses one server frame; null for anything that is not a known reading message.
  var LIVE_TYPES = ["ready", "subscribed", "pong", "study", "counts", "presence", "stat", "resync", "error"];
  function parseLiveMessage(raw) {
    var msg;
    try {
      msg = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (e) {
      return null;
    }
    return msg && typeof msg === "object" && LIVE_TYPES.indexOf(msg.type) !== -1 ? msg : null;
  }

  // Everything impure is injected (tests pass a fake WebSocket and timers):
  //   deps.WebSocket, deps.url() -> string|null, deps.setTimeout/clearTimeout/setInterval/clearInterval,
  //   deps.now(), deps.random().
  // Events (on): study {uid, rev, wl, report, lists} (older revs of a uid are dropped), counts {lists},
  // presence {uid, entries}, stat {list, uid}, resync (state may have been missed: refetch), health (bool),
  // subscribe-failed {code, error}, error, session-ended (closed with LIVE_SESSION_ENDED_CODE; the socket stops).
  function createLive(deps) {
    var L = {
      ws: null,
      started: false,
      attempt: 0,
      everReady: false,
      healthy: false,
      session: null,
      subscribed: false,
      watchUids: [],
      watchKey: "",
      lastMsgAt: 0,
      reconnectTimer: null,
      pingTimer: null,
      revs: {},
      handlers: {},
    };

    function emit(name, arg) {
      (L.handlers[name] || []).slice().forEach(function (fn) {
        try {
          fn(arg);
        } catch (e) {
          /* a bad listener must not stop the others */
        }
      });
    }
    function on(name, fn) {
      (L.handlers[name] = L.handlers[name] || []).push(fn);
      return function () {
        L.handlers[name] = (L.handlers[name] || []).filter(function (f) {
          return f !== fn;
        });
      };
    }
    function setHealthy(v) {
      v = !!v;
      if (v === L.healthy) return;
      L.healthy = v;
      emit("health", v);
    }
    function isOpen() {
      return !!L.ws && L.ws.readyState === 1;
    }
    function send(obj) {
      if (!isOpen()) return false;
      try {
        L.ws.send(JSON.stringify(obj));
        return true;
      } catch (e) {
        return false;
      }
    }
    function sendSubscribe() {
      if (L.session) send({ type: "subscribe", session: L.session });
    }
    function sendWatch() {
      send({ type: "watch", uids: L.watchUids });
    }

    function handleMessage(raw) {
      var msg = parseLiveMessage(raw);
      if (!msg) return null;
      L.lastMsgAt = deps.now();
      switch (msg.type) {
        case "ready":
          L.attempt = 0;
          var reconnect = L.everReady;
          L.everReady = true;
          L.subscribed = false;
          sendSubscribe();
          if (L.watchUids.length) sendWatch();
          // Without a session there is nothing to wait for (the viewer only watches its study).
          if (!L.session) setHealthy(true);
          if (reconnect) emit("resync", { reason: "reconnect" });
          break;
        case "subscribed":
          L.subscribed = true;
          setHealthy(true);
          emit("subscribed", msg);
          break;
        case "study":
          if (typeof msg.uid !== "string") return msg;
          if (typeof msg.rev === "number" && L.revs[msg.uid] !== undefined && msg.rev < L.revs[msg.uid]) break;
          if (typeof msg.rev === "number") L.revs[msg.uid] = msg.rev;
          emit("study", msg);
          break;
        case "counts":
        case "presence":
        case "stat":
          emit(msg.type, msg);
          break;
        case "resync":
          emit("resync", { reason: "server" });
          break;
        case "error":
          if (msg.ref === "subscribe") {
            // Unknown/expired session or Reading off: counts will not arrive, so polling must carry on.
            L.subscribed = false;
            setHealthy(false);
            emit("subscribe-failed", msg);
          }
          emit("error", msg);
          break;
        default:
          break;
      }
      return msg;
    }

    function clearTimers() {
      if (L.reconnectTimer) deps.clearTimeout(L.reconnectTimer);
      L.reconnectTimer = null;
      if (L.pingTimer) deps.clearInterval(L.pingTimer);
      L.pingTimer = null;
    }

    function scheduleReconnect() {
      if (!L.started || L.reconnectTimer) return;
      var delay = liveBackoffMs(L.attempt++, deps.random ? deps.random() : undefined);
      L.reconnectTimer = deps.setTimeout(function () {
        L.reconnectTimer = null;
        connect();
      }, delay);
    }

    function onGone(ws) {
      if (L.ws !== ws) return; // an older socket
      L.ws = null;
      L.subscribed = false;
      if (L.pingTimer) deps.clearInterval(L.pingTimer);
      L.pingTimer = null;
      setHealthy(false);
      scheduleReconnect();
    }

    function connect() {
      if (!L.started || L.ws) return;
      var url = null;
      try {
        url = deps.url();
      } catch (e) {
        url = null;
      }
      if (!url || !deps.WebSocket) {
        scheduleReconnect(); // no token yet / no WebSocket support: keep polling, look again later
        return;
      }
      var ws;
      try {
        ws = new deps.WebSocket(url);
      } catch (e) {
        scheduleReconnect();
        return;
      }
      L.ws = ws;
      L.lastMsgAt = deps.now();
      ws.onmessage = function (ev) {
        if (L.ws === ws) handleMessage(ev && ev.data);
      };
      ws.onclose = function (ev) {
        if (ev && ev.code === LIVE_SESSION_ENDED_CODE && L.ws === ws) {
          L.started = false;
          clearTimers();
          L.ws = null;
          L.subscribed = false;
          setHealthy(false);
          emit("session-ended", { code: ev.code });
          return;
        }
        onGone(ws);
      };
      ws.onerror = function () {
        // always followed by close; nothing to add
      };
      L.pingTimer = deps.setInterval(function () {
        if (!isOpen()) return;
        if (deps.now() - L.lastMsgAt > LIVE_DEAD_MS) {
          try {
            ws.close();
          } catch (e) {
            /* ignore */
          }
          onGone(ws);
          return;
        }
        send({ type: "ping" });
      }, LIVE_PING_MS);
    }

    return {
      on: on,
      start: function () {
        if (L.started) return;
        L.started = true;
        connect();
      },
      stop: function () {
        L.started = false;
        clearTimers();
        var ws = L.ws;
        L.ws = null;
        if (ws) {
          try {
            ws.close();
          } catch (e) {
            /* ignore */
          }
        }
        setHealthy(false);
      },
      // The session whose lists/counts to follow. Same id again re-sends subscribe (list set changed).
      subscribe: function (id) {
        L.session = id || null;
        if (L.session) {
          L.subscribed = false;
          sendSubscribe();
        }
      },
      // The studies to follow (visible rows / the open study), replacing the previous set.
      watch: function (uids) {
        var list = [];
        (uids || []).forEach(function (u) {
          if (u && list.indexOf(u) === -1 && list.length < LIVE_MAX_WATCH) list.push(u);
        });
        var key = list.slice().sort().join("|");
        if (key === L.watchKey) return;
        L.watchKey = key;
        L.watchUids = list;
        sendWatch();
      },
      forget: function (uid) {
        delete L.revs[uid];
      },
      isHealthy: function () {
        return L.healthy;
      },
      isStarted: function () {
        return L.started;
      },
      handleMessage: handleMessage,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // API client
  // ---------------------------------------------------------------------------------------------

  var env = {
    fetch: function () {
      return root.fetch.apply(root, arguments);
    },
    apiHost: function () {
      return root.getApiHost();
    },
    token: function () {
      return typeof root.getStoredBearerToken === "function" ? root.getStoredBearerToken() : null;
    },
    onUnauthorized: function () {
      if (typeof root.removeAccessToken === "function") root.removeAccessToken();
    },
  };
  // Tests (and embedding pages) replace pieces of the environment.
  function configure(overrides) {
    Object.keys(overrides || {}).forEach(function (k) {
      env[k] = overrides[k];
    });
  }

  function ReadingError(message, status, body) {
    var e = new Error(message);
    e.name = "ReadingError";
    e.status = status;
    e.body = body;
    return e;
  }

  // One call. Resolves to { status, body, headers } for 2xx (204 -> body null); rejects with a
  // ReadingError (message = the API's {error}, status, body = parsed JSON) for anything else, so a
  // 409 keeps its { error, claim, state }.
  //
  // opts.token: send THIS bearer token instead of the portal's own (reading-group mode: every
  // per-study call carries the token of the study's org). A 401 for such a call never clears the
  // portal's own session (removeAccessToken would log the whole page out for one stale org token);
  // the caller sees the error with `orgToken: true` and renews the group session.
  async function rawCall(method, path, data, opts) {
    var headers = { Accept: "application/json" };
    var token = opts && opts.token ? opts.token : env.token();
    if (token) headers.Authorization = "Bearer " + token;
    var init = { method: method, headers: headers, cache: "no-store" };
    if (data !== undefined && data !== null && method !== "GET" && method !== "HEAD") {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(data);
    }
    if (opts && opts.signal) init.signal = opts.signal;
    var res = await env.fetch(env.apiHost() + path, init);
    if (res.status === 204) return { status: 204, body: null, headers: res.headers };
    var text = await res.text();
    var body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch (e) {
        body = null;
      }
    }
    if (!res.ok) {
      if (res.status === 401 && !(opts && opts.token)) env.onUnauthorized();
      var msg = (body && (body.error || body.message)) || text || "Request failed with status " + res.status;
      var err = ReadingError(String(msg), res.status, body);
      if (opts && opts.token) err.orgToken = true;
      throw err;
    }
    return { status: res.status, body: body, headers: res.headers };
  }

  function enc(s) {
    return encodeURIComponent(s);
  }

  // The API client. `tok` (optional) pins every call of the returned object to that bearer token;
  // api.forToken(t) / SBReading.group.api(org) build such bound clients. Same host, different token.
  function buildApi(tok) {
    function call(method, path, data, opts) {
      return rawCall(method, path, data, tok ? Object.assign({}, opts, { token: tok }) : opts);
    }
    function post(path, data) {
      return call("POST", path, data === undefined ? {} : data).then(function (r) {
        return r.body;
      });
    }
    var api = {
    // worklists
    listWorklists: function () {
      return call("GET", "/worklists").then(function (r) {
        return r.body || [];
      });
    },
    getWorklist: function (id) {
      return call("GET", "/worklists/" + enc(id)).then(function (r) {
        return r.body;
      });
    },
    createWorklist: function (wl) {
      return post("/worklists", wl);
    },
    updateWorklist: function (id, wl) {
      return call("PUT", "/worklists/" + enc(id), wl).then(function (r) {
        return r.body;
      });
    },
    deleteWorklist: function (id) {
      return call("DELETE", "/worklists/" + enc(id)).then(function () {
        return true;
      });
    },
    previewWorklist: function (body) {
      return call("POST", "/worklists/preview", body).then(function (r) {
        return { rows: r.body || [], total: r.headers && r.headers.get ? Number(r.headers.get("X-Total-Count")) || null : null };
      });
    },
    importPresets: function (presets) {
      return post("/worklists/import-presets", { presets: presets });
    },
    // sessions
    createSession: function (worklists, status) {
      return post("/reading/session", { worklists: worklists, status: status });
    },
    updateSession: function (id, patch) {
      return call("PUT", "/reading/session/" + enc(id), patch).then(function (r) {
        return r.body;
      });
    },
    sessionCounts: function (id) {
      return call("GET", "/reading/session/" + enc(id) + "/counts").then(function (r) {
        return r.body;
      });
    },
    // 200 {studyUid, claim, worklist} or null for 204 (nothing to read)
    readNext: function (session, skip, reason) {
      var body = { session: session };
      if (skip) body.skip = skip;
      if (reason) body.reason = reason;
      return call("POST", "/reading/next", body).then(function (r) {
        return r.status === 204 ? null : r.body;
      });
    },
    // per study
    study: function (uid) {
      return call("GET", "/reading/studies/" + enc(uid)).then(function (r) {
        return r.body;
      });
    },
    claim: function (uid, session) {
      return post("/reading/studies/" + enc(uid) + "/claim", session ? { session: session } : {});
    },
    heartbeat: function (uid, session) {
      return post("/reading/studies/" + enc(uid) + "/heartbeat", session ? { session: session } : {});
    },
    release: function (uid, reason) {
      return post("/reading/studies/" + enc(uid) + "/release", reason ? { reason: reason } : {});
    },
    takeover: function (uid, session, reason) {
      var b = { confirm: true };
      if (session) b.session = session;
      if (reason) b.reason = reason;
      return post("/reading/studies/" + enc(uid) + "/takeover", b);
    },
    setState: function (uid, to, reason) {
      return post("/reading/studies/" + enc(uid) + "/state", reason ? { to: to, reason: reason } : { to: to });
    },
    hold: function (uid, reason) {
      return post("/reading/studies/" + enc(uid) + "/hold", { reason: reason });
    },
    unhold: function (uid, reason) {
      return post("/reading/studies/" + enc(uid) + "/unhold", reason ? { reason: reason } : {});
    },
    skip: function (uid, reason) {
      return post("/reading/studies/" + enc(uid) + "/skip", { reason: reason });
    },
    assign: function (uid, user) {
      return post("/reading/studies/" + enc(uid) + "/assign", { user: user || null });
    },
    setPriority: function (uid, priority, reason) {
      return post("/reading/studies/" + enc(uid) + "/priority", { priority: priority, reason: reason });
    },
    notes: function (uid) {
      return call("GET", "/reading/studies/" + enc(uid) + "/notes").then(function (r) {
        return (r.body && r.body.notes) || [];
      });
    },
    addNote: function (uid, text) {
      return post("/reading/studies/" + enc(uid) + "/notes", { text: text });
    },
    // presence: { [uid]: [{user, name, mode}] }; uids are sent in chunks (URL length)
    presence: async function (uids, chunk) {
      var out = {};
      var size = chunk || 100;
      for (var i = 0; i < uids.length; i += size) {
        var part = uids.slice(i, i + size);
        var r = await call("GET", "/reading/presence?uids=" + part.map(enc).join(","));
        Object.assign(out, r.body || {});
      }
      return out;
    },
    beatPresence: function (uid, mode) {
      return post("/reading/presence", { uid: uid, mode: mode });
    },
    users: function () {
      return call("GET", "/config/users").then(function (r) {
        return r.body || [];
      });
    },
    // peer review (phase 3): score is one of PEER_SCORES codes
    peerReview: function (uid, score, comment) {
      var b = { score: score };
      if (comment) b.comment = comment;
      return post("/reading/studies/" + enc(uid) + "/peer-review", b);
    },
    peerSummary: function (days) {
      return call("GET", "/reading/peer-review/summary" + (days ? "?days=" + enc(days) : "")).then(function (r) {
        return r.body;
      });
    },
    // linked studies (phase 2)
    link: function (uid, withUid) {
      return post("/reading/studies/" + enc(uid) + "/link", { with: withUid });
    },
    unlink: function (uid) {
      return post("/reading/studies/" + enc(uid) + "/unlink", {});
    },
    // reading groups, reader side (platform routes: use the caller's own token, not an org token)
    groups: function () {
      return call("GET", "/reading/groups").then(function (r) {
        return (r.body && r.body.groups) || [];
      });
    },
    groupWorklists: function (g) {
      return call("GET", "/reading/groups/" + enc(g) + "/worklists").then(function (r) {
        return (r.body && r.body.worklists) || [];
      });
    },
    groupCreateSession: function (g, worklists, status) {
      var b = {};
      if (worklists) b.worklists = worklists;
      if (status) b.status = status;
      return post("/reading/groups/" + enc(g) + "/session", b);
    },
    groupUpdateSession: function (g, id, patch) {
      return call("PUT", "/reading/groups/" + enc(g) + "/session/" + enc(id), patch).then(function (r) {
        return r.body;
      });
    },
    groupSessionCounts: function (g, id) {
      return call("GET", "/reading/groups/" + enc(g) + "/session/" + enc(id) + "/counts").then(function (r) {
        return r.body;
      });
    },
    // 200 {org, studyUid, claim, worklist} or null (204)
    groupNext: function (g, body) {
      return call("POST", "/reading/groups/" + enc(g) + "/next", body).then(function (r) {
        return r.status === 204 ? null : r.body;
      });
    },
  };
    return api;
  }
  var api = buildApi(null);
  var boundApis = {};
  // A client whose every call carries `token` (cached per token string).
  api.forToken = function (token) {
    if (!token) return api;
    return boundApis[token] || (boundApis[token] = buildApi(token));
  };

  // ---------------------------------------------------------------------------------------------
  // Session state
  // ---------------------------------------------------------------------------------------------

  var SESSION_KEY = "sb-reading-session";
  var POLL_MS = 30000;

  function store(kind) {
    try {
      return root[kind] || null;
    } catch (e) {
      return null; // storage blocked
    }
  }
  function storedSessionId() {
    try {
      var s = store("sessionStorage");
      return s ? s.getItem(SESSION_KEY) : null;
    } catch (e) {
      return null;
    }
  }
  function rememberSessionId(id) {
    try {
      var s = store("sessionStorage");
      if (!s) return;
      if (id) s.setItem(SESSION_KEY, id);
      else s.removeItem(SESSION_KEY);
    } catch (e) {
      /* storage blocked: the session just isn't remembered across reloads */
    }
  }

  var state = {
    id: storedSessionId(),
    status: "reading",
    worklists: [],
    lists: [], // [{id, name, count, overdue, stat}]
    statBaseline: null, // {listId: stat} from the previous counts answer
    timer: null,
    listeners: [],
    onNewStat: null,
  };

  function emit() {
    state.listeners.slice().forEach(function (fn) {
      try {
        fn(state.lists);
      } catch (e) {
        /* a bad listener must not stop the others */
      }
    });
  }

  function applyCounts(lists) {
    // While the live socket is healthy its `stat` pushes raise the alert (they name the study); detecting
    // the same arrival again from the counts would alert twice.
    var hits = live.isHealthy() ? [] : newStatLists(state.statBaseline, lists);
    var base = {};
    (lists || []).forEach(function (l) {
      base[l.id] = Number(l.stat) || 0;
    });
    state.statBaseline = base;
    state.lists = lists || [];
    emit();
    if (hits.length && typeof state.onNewStat === "function") state.onNewStat(hits);
  }

  // Create (or re-attach to) the session for these lists. An id left in sessionStorage is reused
  // via PUT; if the server forgot it (TTL, 404) a new one is created.
  async function startSession(worklists, status) {
    state.worklists = worklists.slice();
    if (status) state.status = status;
    var answer = null;
    if (state.id) {
      try {
        answer = await api.updateSession(state.id, { worklists: state.worklists, status: state.status });
      } catch (e) {
        if (e.status !== 404 && e.status !== 403) throw e;
        state.id = null;
      }
    }
    if (!answer) answer = await api.createSession(state.worklists, state.status);
    state.id = (answer.session && (answer.session.id || answer.session._id)) || state.id;
    rememberSessionId(state.id);
    applyCounts(answer.lists);
    live.subscribe(state.id);
    return answer;
  }

  async function setSessionLists(worklists) {
    state.worklists = worklists.slice();
    if (!state.id) return startSession(worklists);
    var answer = await api.updateSession(state.id, { worklists: state.worklists });
    applyCounts(answer.lists);
    live.subscribe(state.id); // the server re-resolves the lists it matches against
    return answer;
  }

  async function setStatus(status) {
    state.status = status;
    if (!state.id) return null;
    var answer = await api.updateSession(state.id, { status: status });
    applyCounts(answer.lists);
    return answer;
  }

  async function pollCounts() {
    if (!state.id) return null;
    try {
      var answer = await api.sessionCounts(state.id);
      applyCounts(answer.lists);
      return answer;
    } catch (e) {
      if (e.status === 404) {
        // Session expired on the server: start over with the same lists.
        state.id = null;
        rememberSessionId(null);
        return startSession(state.worklists).catch(function () {
          return null;
        });
      }
      return null; // transient: try again next tick
    }
  }

  // 30 s normally; 120 s while the live socket is healthy (it still catches anything the socket missed).
  function pollMs() {
    return live.isHealthy() ? POLL_MS_LIVE : POLL_MS;
  }
  function startPolling() {
    stopPolling();
    state.timer = root.setInterval(pollCounts, pollMs());
    if (root.addEventListener) root.addEventListener("focus", pollCounts);
  }
  function stopPolling() {
    if (state.timer) root.clearInterval(state.timer);
    state.timer = null;
    if (root.removeEventListener) root.removeEventListener("focus", pollCounts);
  }
  function onCounts(fn) {
    state.listeners.push(fn);
  }

  // The shared live socket. Its `counts` feed the same state as polling; the page wires study/presence/stat.
  var live = createLive({
    WebSocket: root.WebSocket,
    url: function () {
      var token = typeof root.getStoredBearerToken === "function" ? root.getStoredBearerToken() : null;
      return liveWsUrl(root.getApiHost(), token);
    },
    setTimeout: function (f, ms) {
      return root.setTimeout(f, ms);
    },
    clearTimeout: function (t) {
      return root.clearTimeout(t);
    },
    setInterval: function (f, ms) {
      return root.setInterval(f, ms);
    },
    clearInterval: function (t) {
      return root.clearInterval(t);
    },
    now: function () {
      return Date.now();
    },
  });
  live.on("counts", function (msg) {
    applyCounts(msg.lists);
  });
  live.on("health", function () {
    if (state.timer) startPolling(); // re-time the poll
  });
  // The session ended while the page was open (#407): signed out, like a 401 from any call.
  live.on("session-ended", function () {
    env.onUnauthorized();
  });

  // ---------------------------------------------------------------------------------------------
  // Reading groups (teleradiology, reader side)
  // ---------------------------------------------------------------------------------------------
  // Token handling (#407): POST /reading/groups/:g/session returns one short-lived token per client org.
  // They live ONLY in this tab's sessionStorage (GROUP_KEY): never localStorage (shared by every tab, outlives
  // the tab), never a URL (history, logs, Referer). The worklist and the viewer are the same tab navigating
  // between pages, so the viewer simply reads the same store (it is told which group and org by the URL's
  // rg/ro, which are not secrets). A tab the user duplicates gets a copy of sessionStorage - same tokens, same
  // expiry; they are capped at the user's own session token so they never outlive it.
  // Counts: the per-tenant live socket does not cover groups, so group mode polls
  // GET /reading/groups/:g/session/:id/counts every 30 s (and on focus) and the page re-reads its rows on the same
  // cadence. One socket per org token was judged not worth N sockets per reader for a 30 s gain.
  // Group-level routes (session, counts, next, rows) take the reader's OWN token (they authorize by e-mail);
  // per-study routes take the study's ORG token.

  var GROUP_KEY = "sb-reading-group";
  function readGroupStore() {
    try {
      var s = store("sessionStorage");
      var v = s ? JSON.parse(s.getItem(GROUP_KEY) || "null") : null;
      return v && typeof v === "object" && v.group && v.tokens ? v : null;
    } catch (e) {
      return null;
    }
  }
  function writeGroupStore(v) {
    try {
      var s = store("sessionStorage");
      if (!s) return;
      if (v) s.setItem(GROUP_KEY, JSON.stringify(v));
      else s.removeItem(GROUP_KEY);
    } catch (e) {
      /* storage blocked: group mode cannot work without it, the caller reports it */
    }
  }

  var group = {
    id: null,
    session: null,
    tokens: {},
    worklists: [],
    status: "reading",
    timer: null,
  };

  function groupPersist(extra) {
    var prev = readGroupStore() || {};
    writeGroupStore(Object.assign({ group: group.id, session: group.session, tokens: group.tokens, current: prev.group === group.id ? prev.current : undefined }, extra || {}));
  }

  function applyGroupAnswer(answer) {
    group.session = (answer.session && (answer.session.id || answer.session._id)) || group.session;
    if (answer.session && answer.session.status) group.status = answer.session.status;
    if (answer.orgs && answer.orgs.length && answer.orgs[0].token) {
      group.tokens = {};
      answer.orgs.forEach(function (o) {
        group.tokens[String(o.org).toLowerCase()] = o.token;
      });
    }
    groupPersist();
    applyCounts(answer.lists);
  }

  // Start (or re-attach to) the group session for these lists. A stored session whose tokens are still
  // valid is kept (PUT); otherwise a new one is created, which mints fresh org tokens.
  async function groupStart(gid, worklists, status, force) {
    group.id = gid;
    group.worklists = (worklists || []).slice();
    if (status) group.status = status;
    var stored = readGroupStore();
    var answer = null;
    if (!force && stored && stored.group === gid && stored.session && !tokensStale(stored.tokens, Date.now())) {
      group.session = stored.session;
      group.tokens = stored.tokens;
      try {
        answer = await api.groupUpdateSession(gid, stored.session, { worklists: group.worklists, status: group.status });
      } catch (e) {
        if (e.status !== 404 && e.status !== 403) throw e;
      }
    }
    if (answer) {
      groupPersist();
      applyCounts(answer.lists);
      return answer;
    }
    answer = await api.groupCreateSession(gid, group.worklists, group.status);
    applyGroupAnswer(answer);
    return answer;
  }
  async function groupSetLists(worklists) {
    group.worklists = worklists.slice();
    var answer = await api.groupUpdateSession(group.id, group.session, { worklists: group.worklists });
    applyCounts(answer.lists);
    return answer;
  }
  async function groupSetStatus(status) {
    group.status = status;
    var answer = await api.groupUpdateSession(group.id, group.session, { status: status });
    applyCounts(answer.lists);
    return answer;
  }
  async function groupPoll() {
    if (!group.id || !group.session) return null;
    try {
      var answer = await api.groupSessionCounts(group.id, group.session);
      applyCounts(answer.lists);
      if (tokensStale(group.tokens, Date.now(), 120)) return groupStart(group.id, group.worklists, group.status, true).catch(function () { return null; });
      return answer;
    } catch (e) {
      if (e.status === 404) return groupStart(group.id, group.worklists, group.status, true).catch(function () { return null; });
      return null;
    }
  }
  function groupStartPolling() {
    groupStopPolling();
    group.timer = root.setInterval(groupPoll, POLL_MS);
    if (root.addEventListener) root.addEventListener("focus", groupPoll);
  }
  function groupStopPolling() {
    if (group.timer) root.clearInterval(group.timer);
    group.timer = null;
    if (root.removeEventListener) root.removeEventListener("focus", groupPoll);
  }
  // Opt in to group mode for this tab; the page reloads and the next init starts a session (fresh tokens).
  function groupChoose(gid) {
    writeGroupStore({ group: gid, session: null, tokens: {} });
  }
  // Leave group mode: forget the tokens.
  function groupLeave() {
    groupStopPolling();
    group.id = null;
    group.session = null;
    group.tokens = {};
    writeGroupStore(null);
  }
  // The client bound to a study's org token (the caller's own client when the org is unknown).
  function groupApi(org) {
    var t = tokenForOrg(group.tokens, org);
    if (!t) throw ReadingError("No access token for organization " + (org || "?") + "; reload to renew the group session", 401, null);
    return api.forToken(t);
  }
  // Remember which org the viewer is about to open (it reads it back from the store).
  function groupSetCurrent(org) {
    var v = readGroupStore();
    if (!v) return;
    v.current = String(org || "").toLowerCase();
    writeGroupStore(v);
  }
  function groupNext(skip, skipOrg, reason) {
    var body = { session: group.session };
    if (skip) {
      body.skip = skip;
      if (skipOrg) body.skipOrg = skipOrg;
      if (reason) body.reason = reason;
    }
    return api.groupNext(group.id, body);
  }

  // Viewer side: in group mode (URL rg=<group>, tokens in this tab's store) make the viewer authenticate as
  // the study's org. Replaces utils.js's getStoredBearerToken / initAccessTokenCheck / removeAccessToken in
  // THIS page only, so the render socket, DICOMweb and the reading bar all use the org token, and an
  // expired org token can never clear the user's real portal session in localStorage. The reader's own
  // token stays reachable as win.__sbHomeToken() (group next/counts need it). Returns the context or null.
  function installGroupViewer(win) {
    var raw = null;
    try {
      raw = win.sessionStorage.getItem(GROUP_KEY);
    } catch (e) {
      raw = null;
    }
    var ctx = groupViewerContext(win.location.search, raw, Date.now());
    if (!ctx) return null;
    win.__sbHomeToken = win.getStoredBearerToken;
    win.__sbGroup = ctx;
    win.getStoredBearerToken = function () {
      return ctx.token;
    };
    win.maybeRefreshSession = function () {
      return false;
    };
    win.removeAccessToken = function () {
      // The org token ended (it is capped at the portal session). Say so; do not touch localStorage.
      if (win.document && win.document.body && !win.document.getElementById("group-session-ended")) {
        var n = win.document.createElement("div");
        n.id = "group-session-ended";
        n.setAttribute("role", "alert");
        n.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:100000;padding:12px 16px;background:#a94442;color:#fff;font-weight:bold;text-align:center;";
        n.textContent = "Your group reading session has ended. Return to the worklist to start a new one.";
        win.document.body.appendChild(n);
      }
    };
    win.initAccessTokenCheck = function () {
      if (ctx.expired) return { error: "Session expired" };
      if (win.$ && win.$.ajaxSetup) win.$.ajaxSetup({ headers: { Authorization: "Bearer " + ctx.token } });
      return { token: ctx.token };
    };
    return ctx;
  }

  var exported = {
    // pure
    parseDicomDT: parseDicomDT,
    readingFromDicomJson: readingFromDicomJson,
    formatDuration: formatDuration,
    slaInfo: slaInfo,
    priorityLabel: priorityLabel,
    stateLabel: stateLabel,
    stateIcon: stateIcon,
    reportLabel: reportLabel,
    flagLabel: flagLabel,
    initials: initials,
    same: same,
    presenceSummary: presenceSummary,
    newStatLists: newStatLists,
    alertModes: alertModes,
    viewerUrl: viewerUrl,
    rowActions: rowActions,
    PEER_SCORES: PEER_SCORES,
    peerScoreLabel: peerScoreLabel,
    validatePeerScore: validatePeerScore,
    canPeerReview: canPeerReview,
    linkTooltip: linkTooltip,
    linkSummaryText: linkSummaryText,
    skippedLinkedText: skippedLinkedText,
    linkCandidates: linkCandidates,
    jwtExp: jwtExp,
    tokenForOrg: tokenForOrg,
    orgLabel: orgLabel,
    tokensStale: tokensStale,
    groupViewerContext: groupViewerContext,
    installGroupViewer: installGroupViewer,
    group: group,
    groupChoose: groupChoose,
    peerRateText: peerRateText,
    readGroupStore: readGroupStore,
    groupStart: groupStart,
    groupSetLists: groupSetLists,
    groupSetStatus: groupSetStatus,
    groupPoll: groupPoll,
    groupStartPolling: groupStartPolling,
    groupStopPolling: groupStopPolling,
    groupLeave: groupLeave,
    groupApi: groupApi,
    groupSetCurrent: groupSetCurrent,
    groupNext: groupNext,
    PRIORITY_LABELS: PRIORITY_LABELS,
    STATE_LABELS: STATE_LABELS,
    // client + session
    configure: configure,
    api: api,
    state: state,
    startSession: startSession,
    setSessionLists: setSessionLists,
    setStatus: setStatus,
    pollCounts: pollCounts,
    startPolling: startPolling,
    stopPolling: stopPolling,
    onCounts: onCounts,
    applyCounts: applyCounts,
    POLL_MS: POLL_MS,
    POLL_MS_LIVE: POLL_MS_LIVE,
    pollMs: pollMs,
    live: live,
    createLive: createLive,
    liveBackoffMs: liveBackoffMs,
    liveWsUrl: liveWsUrl,
    parseLiveMessage: parseLiveMessage,
    readingFromWl: readingFromWl,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = exported;
  if (typeof window !== "undefined") window.SBReading = exported;
})(typeof window !== "undefined" ? window : globalThis);
