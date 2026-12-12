// Study notes in the viewer (#890, #1015): a notes indicator on the patient bar, in every viewer session (no reading
// session or reading worklist needed), and the thread dialog it opens. It is the viewer's only way to the notes (the
// reading bar's Notes button was removed in #1015): always there for a user with worklist.notes, muted "Notes" at 0
// so the first note can be added, "Notes (N)" otherwise. API: GET/POST /v1/reading/studies/:uid/notes
// (api-server/http/handlers/reading.js).
//
// Classic script (global `SBStudyNotes`, loaded by portal/viewer.html before reading-bar.js); also
// `module.exports` for the pure helpers (test/study-notes.test.js). The DOM/network half only runs in a browser.
//
// Principles:
//  - Viewing never depends on notes: a failed request shows nothing, with no toast and no alert (the reason for
//    the own fetch wrapper instead of utils.js's request()).
//  - Patient safety: the indicator is about the study of the active pane, so a prior's notes are reachable and
//    the count never belongs to a study off screen. It clears the moment that study changes; a late response is
//    kept for its own study and not painted.
//  - One request per study actually displayed, once per page (a thread reloads when opened). Never for every
//    related study in the series panel.
//  - The count comes from the notes reply only (never the worklist's _wl.notesCount), and the reply after adding a
//    note repaints it at once.
//  - Highlighted until the thread of that study has been opened, in memory only. Never a modal on its own:
//    radiologists start scrolling at once and it would take the keyboard.
//  - Inside #patient-info-bar, so the secondary windows' mirrored toolbar shows it too (#706); a click there
//    clicks this button, and the dialog opens in this window like the viewer's other dialogs. Secondary windows
//    run no viewer logic and never load this script, so they cause no requests of their own.

(function (root) {
  "use strict";

  // ---------------------------------------------------------------------------------------------
  // Pure helpers (node-tested)

  var IMPORTED_LABEL = "Imported from prior system";

  function esc(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /** The study's note count from a notes reply; total counts past the API's list limit. */
  function noteCount(body) {
    if (!body) return 0;
    if (typeof body.total === "number") return body.total;
    return Array.isArray(body.notes) ? body.notes.length : 0;
  }

  function importedLabel(note) {
    return note && note.source === "iw-import" ? IMPORTED_LABEL : "";
  }

  function noteHtml(note) {
    var n = note || {};
    var when = n.ts ? new Date(n.ts) : null;
    var imported = importedLabel(n);
    return '<div class="sn-note"><div class="sn-note-head"><strong>' + esc(n.name || n.user || "Unknown") + "</strong> " +
      '<span class="text-muted">' + esc(when && isFinite(when.getTime()) ? when.toLocaleString() : "") + "</span>" +
      (imported ? ' <span class="text-muted sn-note-source">' + esc(imported) + "</span>" : "") +
      '</div><div class="sn-note-text">' + esc(n.text) + "</div></div>";
  }

  /** The thread's list, oldest first as the API returns it, saying so when the API returned only part of it. */
  function threadHtml(body) {
    var notes = (body && body.notes) || [];
    if (!notes.length) return '<em class="text-muted">No notes yet.</em>';
    var count = noteCount(body);
    return notes.map(noteHtml).join("") +
      (count > notes.length ? '<p class="text-muted">Showing the oldest ' + notes.length + " of " + count + " notes.</p>" : "");
  }

  /**
   * What the patient bar shows, or null for nothing. entry: the notes reply (null until it arrived, or when it
   * failed: nothing then); opts: {canView, acknowledged, label}, canView false (no worklist.notes) shows nothing,
   * label being the pane's name for a study other than the opened one ("PRIOR 2024-03-01"), as on the pane HUD.
   * At 0 notes: a muted "Notes" (no count, no highlight) that opens the thread to add the first one.
   */
  function indicatorView(entry, opts) {
    var o = opts || {};
    if (!entry || o.canView === false) return null;
    var count = noteCount(entry);
    var suffix = o.label ? " " + o.label : "";
    var about = " on this study" + (o.label ? " (" + o.label + ")" : "");
    if (!count) {
      return {
        text: "Notes" + suffix,
        title: "No notes" + about + "." + (entry.canAdd === true ? " Click to add one." : ""),
        highlight: false,
        empty: true,
      };
    }
    return {
      text: "Notes (" + count + ")" + suffix,
      title: count + (count === 1 ? " note" : " notes") + about + ". Click to read.",
      highlight: !o.acknowledged,
      empty: false,
    };
  }

  /**
   * Notes per study and which study is displayed. fetchNotes(uid) -> Promise<{status, body}>; onChange() when what
   * the indicator should show may have changed. Holds the stale-response rules, so they are testable without a DOM.
   */
  function createStore(fetchNotes, onChange) {
    var entries = {};
    var latest = {};
    var pending = {};
    var acknowledged = {};
    var displayed = "";

    function load(uid) {
      var seq = (latest[uid] = (latest[uid] || 0) + 1);
      pending[uid] = true;
      return Promise.resolve().then(function () { return fetchNotes(uid); }).then(null, function () { return null; }).then(function (res) {
        // A newer request for this study is on its way and decides.
        if (latest[uid] !== seq) return entries[uid] || null;
        pending[uid] = false;
        if (!res || res.status !== 200 || !res.body) return null;
        entries[uid] = res.body;
        if (uid === displayed) onChange();
        return res.body;
      });
    }

    return {
      // Called on every selection change, scroll ticks included: nothing happens unless the study changed.
      show: function (uid) {
        var next = uid || "";
        if (next === displayed) return;
        displayed = next;
        onChange();
        if (next && !entries[next] && !pending[next]) load(next);
      },
      refresh: load,
      get: function (uid) { return entries[uid] || null; },
      displayed: function () { return displayed; },
      acknowledge: function (uid) {
        if (acknowledged[uid]) return;
        acknowledged[uid] = true;
        if (uid === displayed) onChange();
      },
      isAcknowledged: function (uid) { return !!acknowledged[uid]; },
    };
  }

  var api = {
    IMPORTED_LABEL: IMPORTED_LABEL, esc: esc, noteCount: noteCount, importedLabel: importedLabel, noteHtml: noteHtml,
    threadHtml: threadHtml, indicatorView: indicatorView, createStore: createStore,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (typeof window === "undefined" || typeof document === "undefined" || typeof jQuery === "undefined") {
    if (root) root.SBStudyNotes = api;
    return;
  }

  // ---------------------------------------------------------------------------------------------
  // Browser half

  var $ = jQuery;
  var describeStudy = function () { return { label: "", title: "" }; };
  // Whether the user may read notes (worklist.notes, as the GET's own check): without it the reply is always empty.
  var canView = function () { return true; };

  // Resolves {status, body}; never throws on HTTP errors and never alert()s. Network failures resolve to {status: 0}.
  function call(method, uid, data) {
    var token = typeof getStoredBearerToken === "function" ? getStoredBearerToken() : null;
    var headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    var opts = { method: method, headers: headers, cache: "no-store" };
    if (data !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(data);
    }
    return fetch(getApiHost() + "/reading/studies/" + encodeURIComponent(uid) + "/notes", opts).then(function (res) {
      return res.json().then(null, function () { return null; }).then(function (body) {
        return { status: res.status, body: body };
      });
    }).catch(function () { return { status: 0, body: null }; });
  }

  var store = createStore(function (uid) { return call("GET", uid); }, render);

  function describe(uid) {
    try {
      return describeStudy(uid) || {};
    } catch (e) {
      return {};
    }
  }

  // Also called by renderStudyMeta, which rewrites #patient-info-meta.
  function render() {
    $("#study-notes").remove();
    var uid = store.displayed();
    var allowed;
    try {
      allowed = canView() !== false;
    } catch (e) {
      allowed = false;
    }
    var view = uid ? indicatorView(store.get(uid), { canView: allowed, acknowledged: store.isAcknowledged(uid), label: describe(uid).label }) : null;
    if (!view) return;
    var button = $("<button type='button' id='study-notes-btn' class='study-notes-btn'></button>")
      .toggleClass("study-notes-unread", view.highlight)
      .toggleClass("study-notes-empty", view.empty)
      .attr({ title: view.title, "aria-label": view.title });
    button.append("<span class='glyphicon glyphicon-comment' aria-hidden='true'></span>");
    button.append($("<span class='meta-value'></span>").text(view.text));
    $("#patient-info-meta").append($("<div id='study-notes' class='meta-item study-notes'></div>").append(button));
  }

  // The thread of one study, whichever study is displayed by the time it is read or added to.
  function openThread(uid) {
    if (!uid) return;
    store.acknowledge(uid);
    var subject = describe(uid).title;
    $("#sn-notes-modal").remove();
    var $m = $('<div class="modal fade" tabindex="-1" role="dialog" id="sn-notes-modal"><div class="modal-dialog"><div class="modal-content">' +
      '<div class="modal-header"><button type="button" class="close" data-dismiss="modal">&times;</button><h4 class="modal-title">Study notes' +
      (subject ? " <small>" + esc(subject) + "</small>" : "") + "</h4></div>" +
      '<div class="modal-body"><div class="sn-notes-list" tabindex="0"><em>Loading...</em></div>' +
      '<div class="sn-add" style="display:none"><hr><div class="form-group"><textarea class="form-control sn-note-input" rows="3" maxlength="2000" placeholder="Add a note"></textarea></div>' +
      '<div class="text-danger sn-note-error" style="display:none"></div></div></div>' +
      '<div class="modal-footer"><button type="button" class="btn btn-default" data-dismiss="modal">Close</button> ' +
      '<button type="button" class="btn btn-primary sn-note-add" style="display:none">Add note</button></div></div></div></div>');
    $("body").append($m);
    $m.on("hidden.bs.modal", function () { $m.remove(); });
    // Typing and scrolling in the dialog must not reach the viewer's hotkeys (bound on the document).
    $m.on("keydown", function (e) { e.stopPropagation(); });

    function paint(entry) {
      $m.find(".sn-notes-list").html(threadHtml(entry));
      $m.find(".sn-add, .sn-note-add").toggle(entry.canAdd === true);
    }
    function reload() {
      return store.refresh(uid).then(function (entry) {
        if (entry) paint(entry);
        else if (!store.get(uid)) $m.find(".sn-notes-list").html('<em class="text-muted">Could not load the notes.</em>');
      });
    }
    $m.on("click", ".sn-note-add", function () {
      var text = String($m.find(".sn-note-input").val() || "").trim();
      if (!text) return;
      var $add = $(this).prop("disabled", true);
      call("POST", uid, { text: text }).then(function (res) {
        $add.prop("disabled", false);
        if (res.status !== 201) {
          $m.find(".sn-note-error").text((res.body && res.body.error) || "Could not add the note").show();
          return;
        }
        $m.find(".sn-note-input").val("");
        $m.find(".sn-note-error").hide();
        // Repaints the indicator too (the store's onChange): the count is the notes reply's, nothing else holds it.
        reload().then(function () {
          var list = $m.find(".sn-notes-list")[0];
          if (list) list.scrollTop = list.scrollHeight;
        });
      });
    });

    if (store.get(uid)) paint(store.get(uid));
    reload();
    $m.modal("show");
  }

  var inited = false;
  // opts.describeStudy(uid) -> {label: the pane's name for a study other than the opened one, title: names it in the dialog};
  // opts.canView() -> false hides the indicator (the user lacks worklist.notes); render() again when that may change.
  function init(opts) {
    if (opts && opts.describeStudy) describeStudy = opts.describeStudy;
    if (opts && opts.canView) canView = opts.canView;
    if (inited) return;
    inited = true;
    // On the parent: renderStudyMeta rewrites the bar's items, and a click in a mirrored toolbar arrives as a click here.
    $("#patient-info-meta").on("click", "#study-notes-btn", function () { openThread(store.displayed()); });
  }

  api.init = init;
  api.show = store.show;
  api.render = render;
  api.openThread = openThread;
  root.SBStudyNotes = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
