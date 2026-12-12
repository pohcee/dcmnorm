// Viewer wiring of the built-in report editor (#492 R1-07 #812; docs/diagnostic-reporting.md 4.1, 7.1, 13.2; viewer side
// in docs/workstation-architecture.md "Report editor"). Classic script (global `ViewerReporting`, loaded by
// portal/viewer.html after report-adapter.js, reading-bar.js and report-panel.js); `module.exports` for the pure helpers
// (test/viewer-reporting.test.js).
//
// Nothing happens unless the org uses the built-in reporting (clientConfig.Reporting.enabled, mode "builtin") and the
// user may see or write reports (report.view or report.draft): only then are the editor's scripts and stylesheet loaded
// (lazily, so the viewer of everyone else is byte-for-byte what it was), and only then is there an editor.
//
// Where the editor goes (7.1):
//   - a reading station with a `report` section: the report window (SurfaceManager onReportWindow(api) ->
//     api.mountEditor(opts), which refuses any study but the one this viewer shows);
//   - otherwise the viewer's third column (#report-panel), which the editor takes over from the HL7 Report panel: the
//     received and prior reports are the editor's own "Priors" tab (this study's reports first).
// The editor is always for this page's study (the URL's studyinstanceuid): a prior shown in a pane never gets the editor
// (patient safety: no report for another study than the one in the primary viewer). The next study is a new viewer
// page, which mounts a new editor (and the report window is re-adopted, blanked in between, by SurfaceManager).
//
// The pieces it connects:
//   - SBReportAdapter (report-adapter.js): the editor's `adapter` (smart references, snapshots, applyReference);
//     ReportPanel.setReferenceHandler(adapter.applyReference); `?ref=<reportId>:<refId>` (openDeepLink) once the study
//     is on screen.
//   - ReadingBar.setReport(bridge): Mark final/prelim become Sign final/prelim while the editor has content; the claim
//     makes the editor read-only (someone else holds it) or editable again (claimed / taken over: reloaded).
//   - SBDictation (F9, the editor's microphone button) and, with Reporting.devices.enabled, SBDictationDevices: device
//     buttons go to the editor (record -> dictation, the rest -> editor.applyCommand, where a Sign always asks first).
//   - Viewer hotkeys (viewport-grid.js routes them here while focus is not in a text field): F9 dictation, F7 insert a
//     reference to the active pane, Ctrl/Cmd+Shift+I insert an image of it, R focus the report.
(function (root) {
  "use strict";

  // Load order of the editor (report-editor.js header).
  var EDITOR_SCRIPTS = [
    "js/reporting/sbr/canonical.js",
    "js/reporting/sbr/model.js",
    "js/reporting/sbr/render/text.js",
    "js/reporting/editor-core.js",
    "js/reporting/report-api.js",
    "js/reporting/report-figures.js",
    "js/reporting/addenda-ui.js",
    "js/reporting/report-editor.js",
  ];
  // A reader's own templates (#887): Manage my templates and Save as my template in the editor's Templates dialog.
  var TEMPLATE_SCRIPTS = ["js/reporting/template-editor.js"];
  var TEMPLATE_STYLES = ["css/template-editor.css"];
  var DICTATION_SCRIPTS = ["js/reporting/dictation-client.js"];
  var DEVICE_SCRIPTS = ["js/vendor/dictation-support/dictation-support.js", "js/reporting/dictation-devices.js"];
  var STYLES = ["css/report-editor.css"];

  function can(perm, config) {
    if (typeof root.hasPerm === "function") return !!root.hasPerm(perm, config);
    return !!(config && Array.isArray(config.Permissions) && config.Permissions.indexOf(perm) >= 0);
  }

  /** The org uses the built-in reporting (a reading station's report section then gets its window). */
  function reportingOn(config) {
    var r = config && config.Reporting;
    return !!(r && r.enabled && r.mode === "builtin");
  }

  /** Built-in reporting for this user: the editor (and its scripts) exist only then. */
  function editorEnabled(config) {
    if (!reportingOn(config)) return false;
    return can("report.view", config) || can("report.draft", config);
  }

  function dictationEnabled(config) {
    var r = config && config.Reporting;
    return editorEnabled(config) && !!(r.dictation && r.dictation.enabled) && can("report.dictate", config);
  }

  /** WebHID devices: only with Reporting.devices.enabled (and dictation, which they drive). */
  function devicesEnabled(config) {
    var r = config && config.Reporting;
    return dictationEnabled(config) && !!(r.devices && r.devices.enabled);
  }

  function personalTemplatesEnabled(config) {
    var r = config && config.Reporting;
    return editorEnabled(config) && !!(r.templates && r.templates.allowPersonal) && can("report.templates_personal", config);
  }

  /** {scripts, styles} to load for this user (site-relative paths, in order); empty when there is no editor. */
  function assetsFor(config) {
    if (!editorEnabled(config)) return { scripts: [], styles: [] };
    var scripts = EDITOR_SCRIPTS.slice();
    if (dictationEnabled(config)) scripts = scripts.concat(DICTATION_SCRIPTS);
    if (devicesEnabled(config)) scripts = scripts.concat(DEVICE_SCRIPTS);
    if (personalTemplatesEnabled(config)) return { scripts: scripts.concat(TEMPLATE_SCRIPTS), styles: STYLES.concat(TEMPLATE_STYLES) };
    return { scripts: scripts, styles: STYLES.slice() };
  }

  /**
   * Viewer-level report hotkeys (the editor handles the same keys itself while it has the focus). -> action or null:
   *   F9 dictate, F7 reference, Ctrl/Cmd+Shift+I image, R focus. None collide with the viewer's tool/preset keys
   *   (s w z p c a 0-9, arrows, PageUp/Down) or the reading bar's Ctrl/Cmd+Enter, Ctrl/Cmd+Shift+Enter, Ctrl/Cmd+].
   */
  function hotkeyAction(event) {
    if (!event || event.altKey) return null;
    var mod = !!(event.ctrlKey || event.metaKey);
    var k = event.key;
    if (k === "F9" && !mod && !event.shiftKey) return "dictate";
    if (k === "F7" && !mod && !event.shiftKey) return "reference";
    if (mod && event.shiftKey && (k === "I" || k === "i")) return "image";
    if (!mod && !event.shiftKey && (k === "r" || k === "R")) return "focus";
    return null;
  }

  /** The editor's `priors` rows from the viewer's related-study search (the current study left out). */
  function priorRows(related, studyUid) {
    return (Array.isArray(related) ? related : [])
      .filter(function (s) { return s && s.studyInstanceUID && s.studyInstanceUID !== studyUid; })
      .map(function (s) { return { uid: s.studyInstanceUID, date: s.studyDate || "", description: s.studyDescription || "" }; });
  }

  /** What the reading bar's Mark buttons do: sign through the editor when it has content and the user may sign. */
  function signKinds(config, hasContent) {
    return {
      final: !!hasContent && can("report.sign_final", config),
      prelim: !!hasContent && can("report.sign_prelim", config),
    };
  }

  var api = {
    EDITOR_SCRIPTS: EDITOR_SCRIPTS,
    DICTATION_SCRIPTS: DICTATION_SCRIPTS,
    DEVICE_SCRIPTS: DEVICE_SCRIPTS,
    STYLES: STYLES,
    TEMPLATE_SCRIPTS: TEMPLATE_SCRIPTS,
    TEMPLATE_STYLES: TEMPLATE_STYLES,
    reportingOn: reportingOn,
    editorEnabled: editorEnabled,
    dictationEnabled: dictationEnabled,
    devicesEnabled: devicesEnabled,
    personalTemplatesEnabled: personalTemplatesEnabled,
    assetsFor: assetsFor,
    hotkeyAction: hotkeyAction,
    priorRows: priorRows,
    signKinds: signKinds,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window === "undefined" || typeof document === "undefined") return;

  // ---------------------------------------------------------------------------------------------
  // Browser half

  var S = {
    on: false, config: null, studyUid: "", grid: null, studyStore: null, adapter: null,
    editor: null, where: null, windowApi: null, related: null, relatedWaiters: [], readOnly: null,
    lastContent: false, unbindDevices: null, columnWired: false,
  };

  // "../" + path from portal/viewer.html, with the page's ?v=<release> (#1045, js/asset-version.js). One script at a
  // time, in order (classic scripts depend on each other).
  function siteUrl(path) {
    var url = new URL("../" + path, document.baseURI).toString();
    return window.SBAssetVersion ? window.SBAssetVersion.url(url, document) : url;
  }
  function loadStyle(path) {
    var href = siteUrl(path);
    if (document.querySelector('link[rel="stylesheet"][href="' + href + '"]')) return;
    var link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.setAttribute("data-reporting", "1");
    document.head.appendChild(link);
  }
  function loadScript(path) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = siteUrl(path);
      s.async = false;
      s.setAttribute("data-reporting", "1");
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error("could not load " + path)); };
      document.head.appendChild(s);
    });
  }
  function loadAssets(config) {
    var assets = assetsFor(config);
    assets.styles.forEach(loadStyle);
    return assets.scripts.reduce(function (p, path) { return p.then(function () { return loadScript(path); }); }, Promise.resolve());
  }

  function wide() {
    return !!(window.matchMedia && window.matchMedia("(min-width: 1100px)").matches);
  }

  function relatedPromise() {
    if (S.related) return Promise.resolve(S.related);
    return new Promise(function (resolve) { S.relatedWaiters.push(resolve); });
  }

  // ----- the editor --------------------------------------------------------------------------------

  function editorOpts() {
    return {
      studyUid: S.studyUid,
      adapter: S.adapter,
      clientConfig: S.config,
      study: studyInfo(),
      onSigned: function (result) {
        if (root.SBStudyWorkspace) root.SBStudyWorkspace.afterSign(); // the sign stored the working set (#881)
        if (root.ReadingBar && root.ReadingBar.refresh) root.ReadingBar.refresh();
        // #387: a version signed with the critical flag -> document the communication now (js/reporting/critical-ui.js).
        if (root.SBCriticalUI) root.SBCriticalUI.afterSign(result, S.config);
      },
    };
  }

  function studyInfo() {
    var entry = S.studyStore && S.studyStore.getEntry ? S.studyStore.getEntry(S.studyUid) : null;
    var m = (entry && entry.metadata) || {};
    return { description: m.StudyDescription || "", date: m.StudyDate || "" };
  }

  function watch(editor) {
    if (!editor || typeof editor.on !== "function") return;
    var notify = function () { contentChanged(); };
    editor.on("ready", notify).on("change", notify).on("signed", notify).on("readonly", notify);
    // Reopened from the editor (#976): the reading bar's Claim follows the new state.
    editor.on("reopened", function () { if (root.ReadingBar && root.ReadingBar.refresh) root.ReadingBar.refresh(); });
    if (S.readOnly) editor.setReadOnly(true, S.readOnly);
  }

  function contentChanged() {
    var has = bridge.hasContent();
    if (has === S.lastContent) return;
    S.lastContent = has;
    if (root.ReadingBar && root.ReadingBar.reportChanged) root.ReadingBar.reportChanged();
  }

  function destroyEditor() {
    var e = S.editor;
    S.editor = null;
    if (e && S.where === "column" && typeof e.destroy === "function") {
      try { e.destroy(); } catch (err) { /* already gone */ }
    }
    S.where = null;
    syncSaveHost();
  }

  function column() {
    return {
      shell: document.querySelector(".viewer-shell"),
      panel: document.getElementById("report-panel"),
      body: document.getElementById("report-panel-body"),
      toggle: document.getElementById("btn-report-toggle"),
      close: document.getElementById("report-panel-close"),
    };
  }

  function setColumnOpen(open) {
    var c = column();
    if (!c.shell) return;
    c.shell.classList.toggle("report-open", !!open);
    if (c.toggle) c.toggle.classList.toggle("active", !!open);
    syncSaveHost();
    try { window.dispatchEvent(new Event("resize")); } catch (e) { /* ignore */ }
  }

  // Save to study and the status line are in the report header while an editor is on screen, else in the viewer (#881).
  function syncSaveHost() {
    if (!root.SBStudyWorkspace) return;
    var c = column();
    root.SBStudyWorkspace.setEditorShown(!!S.editor && (S.where === "window" || (S.where === "column" && !!c.shell && c.shell.classList.contains("report-open"))));
  }

  function wireColumn() {
    if (S.columnWired) return;
    S.columnWired = true;
    var c = column();
    if (c.toggle) {
      c.toggle.addEventListener("click", function () {
        if (S.where !== "column") return;
        setColumnOpen(!c.shell.classList.contains("report-open"));
      });
    }
    if (c.close) c.close.addEventListener("click", function () { if (S.where === "column") setColumnOpen(false); });
  }

  /** The editor in the viewer's third column (no reading station report section). */
  function mountColumn() {
    if (!S.on || S.where === "column") return S.editor;
    var c = column();
    if (!c.body || !root.SBReportEditor) return null;
    destroyEditor();
    wireColumn();
    c.shell.classList.add("report-editor-on");
    c.body.textContent = "";
    c.body.className = "card-body report-panel-body report-editor-host";
    if (c.toggle) {
      c.toggle.style.display = "";
      c.toggle.title = "Report (R)";
      var badge = document.getElementById("btn-report-badge");
      if (badge) badge.textContent = "";
    }
    S.editor = root.SBReportEditor.mount(c.body, editorOpts());
    S.where = "column";
    watch(S.editor);
    // Open for whoever writes reports (wide screens; narrow ones overlay the images, opened with the button or R).
    if (wide() && can("report.draft", S.config)) setColumnOpen(true);
    else if (S.editor && S.editor.ready) {
      S.editor.ready.then(function () {
        var st = S.editor && S.editor.state ? S.editor.state() : null;
        if (st && st.mode !== "none" && wide()) setColumnOpen(true);
      });
    }
    syncSaveHost();
    return S.editor;
  }

  /** The editor in the reading station's report window (SurfaceManager onReportWindow). */
  function mountInWindow(windowApi) {
    if (!S.on || !windowApi || typeof windowApi.mountEditor !== "function") return null;
    destroyEditor();
    var c = column();
    if (c.shell) c.shell.classList.remove("report-editor-on");
    setColumnOpen(false);
    if (c.toggle) c.toggle.style.display = "none";
    if (c.body) c.body.textContent = "";
    var instance = windowApi.mountEditor(editorOpts());
    if (!instance) return null;
    S.editor = instance;
    S.where = "window";
    S.windowApi = windowApi;
    watch(instance);
    syncSaveHost();
    return instance;
  }

  /** Bring the report forward: open the column, or focus the report window. */
  function show(focus) {
    if (!S.editor) return;
    if (S.where === "column") setColumnOpen(true);
    if (S.where === "window" && S.windowApi && S.windowApi.host) {
      try { S.windowApi.host.ownerDocument.defaultView.focus(); } catch (e) { /* closed */ }
    }
    if (focus && typeof S.editor.focus === "function") S.editor.focus();
  }

  // ----- reading bar bridge (13.2) -----------------------------------------------------------------

  var bridge = {
    hasContent: function () {
      try { return !!(S.editor && S.editor.hasContent()); } catch (e) { return false; }
    },
    signKinds: function () { return signKinds(S.config, bridge.hasContent()); },
    sign: function (kind) {
      if (!S.editor) return Promise.resolve({ ok: false, reason: "no_editor" });
      show(false);
      return Promise.resolve(S.editor.sign(kind));
    },
    // Someone else holds the claim (or mine was lost): the editor keeps the draft, read only, naming the holder.
    setReadOnly: function (ro, info) {
      S.readOnly = ro ? info || {} : null;
      if (S.editor) S.editor.setReadOnly(!!ro, info || {});
    },
    // The claim is mine (claimed, taken over, claimed again): editable, and the draft reloaded from the server.
    claimed: function () {
      S.readOnly = null;
      var e = S.editor;
      if (!e) return;
      var st = e.state ? e.state() : {};
      var reloads = st.readOnly && (st.mode === "draft" || st.mode === "addendum");
      e.setReadOnly(false, {});
      if (!reloads) e.reload();
    },
    show: function () { show(true); },
  };

  // ----- dictation devices -------------------------------------------------------------------------

  function wireDevices() {
    var D = root.SBDictation;
    var H = root.SBDictationDevices;
    if (!D || !H || !devicesEnabled(S.config) || S.unbindDevices) return;
    try {
      if (!H.isSupported()) return;
      // Through the editor, so the transcript goes into the report (the editor's start() carries the callbacks).
      var facade = {
        getState: function () { return D.getState(); },
        toggle: function () { if (S.editor) S.editor.toggleDictation(); },
        pttDown: function () {
          if (!S.editor) return;
          if (S.editor.state().dictating) D.pttDown();
          else S.editor.toggleDictation();
        },
        pttUp: function () { D.pttUp(); },
        pause: function () { D.pause(); },
        on: function (n, f) { return D.on(n, f); },
      };
      // Every other button is an editor command; sign_prelim / sign_final always ask first (applyCommand).
      S.unbindDevices = H.bindDictation(H.manager(), facade, { onAction: function (action) { if (S.editor) S.editor.applyCommand(action); } });
      Promise.resolve(H.init()).catch(function (e) { console.warn("[reporting] dictation devices unavailable", e && e.message ? e.message : e); });
    } catch (e) {
      console.warn("[reporting] dictation devices unavailable", e && e.message ? e.message : e);
    }
  }

  // ----- public ------------------------------------------------------------------------------------

  /**
   * opts: {config, studyUid, grid, studyStore}. Loads the editor when this user has one; resolves true when reporting
   * is on for this viewer (then mountColumn / mountInWindow put the editor somewhere), false otherwise (nothing changed).
   */
  function init(opts) {
    opts = opts || {};
    S.config = opts.config || null;
    S.studyUid = opts.studyUid || "";
    S.grid = opts.grid || null;
    S.studyStore = opts.studyStore || null;
    if (!S.studyUid || !editorEnabled(S.config) || !S.grid || !S.studyStore || !root.SBReportAdapter) return Promise.resolve(false);
    return loadAssets(S.config).then(function () {
      if (!root.SBReportEditor) return false;
      S.adapter = root.SBReportAdapter.create({
        grid: S.grid,
        studyStore: S.studyStore,
        currentStudyUid: function () { return S.studyUid; },
        getReportId: function () {
          var st = S.editor && S.editor.state ? S.editor.state() : null;
          return st && st.reportId ? st.reportId : null;
        },
      });
      S.adapter.listPriorStudies = function () {
        return relatedPromise().then(function (list) { return priorRows(list, S.studyUid); });
      };
      // A pane showing another study never moves the editor: it stays on this page's study (patient safety). Should
      // anything have mounted it for another one, it is put back on this study.
      S.adapter.onStudyChanged(function () {
        if (S.editor && S.editor.studyUid && S.editor.studyUid !== S.studyUid) {
          var where = S.where;
          var windowApi = S.windowApi;
          destroyEditor();
          if (where === "window") mountInWindow(windowApi);
          else mountColumn();
        }
      });
      if (root.ReportPanel && root.ReportPanel.setReferenceHandler) root.ReportPanel.setReferenceHandler(S.adapter.applyReference);
      if (root.ReadingBar && root.ReadingBar.setReport) root.ReadingBar.setReport(bridge);
      wireDevices();
      S.on = true;
      return true;
    }).catch(function (e) {
      console.warn("[reporting] the report editor could not be loaded", e && e.message ? e.message : e);
      return false;
    });
  }

  // The related-study search result (rows {studyInstanceUID, studyDate, studyDescription}, this study included).
  function setRelatedStudies(list) {
    S.related = Array.isArray(list) ? list.slice() : [];
    var waiters = S.relatedWaiters;
    S.relatedWaiters = [];
    waiters.forEach(function (w) { w(S.related); });
  }

  // `?ref=<reportId>:<refId>`: once the study is on screen, load that report version's canonical form and show the
  // reference in the active pane. Resolves whether it was applied.
  function openDeepLink(search) {
    if (!S.on || !S.adapter || !root.SBReportAdapter.parseRefParam(search)) return Promise.resolve(false);
    var reportApi = root.SBReportApi.create();
    var refId = root.SBReportAdapter.parseRefParam(search).refId;
    // The newest version (of those the user may read) that has the reference: count from GET /bucket/:uid/reports.
    function versionWith(reportId, n) {
      if (n < 1) return Promise.resolve(null);
      return reportApi.getVersion(reportId, n).then(function (v) {
        var c = v && v.version ? v.version.canonical : v && v.canonical;
        return c && root.SBReportAdapter.findReference(c, refId) ? c : versionWith(reportId, n - 1);
      }, function () { return versionWith(reportId, n - 1); });
    }
    return root.SBReportAdapter.openDeepLink(S.adapter, search, {
      loadCanonical: function (reportId) {
        return reportApi.studyReports(S.studyUid).then(function (list) {
          var rep = (list || []).filter(function (r) { return r && r.reportId === reportId; })[0];
          return rep ? versionWith(reportId, Math.min(Number(rep.count) || 1, 50)) : null;
        });
      },
    }).then(function (ok) {
      if (!ok && typeof root.setStatusText === "function") root.setStatusText("The report reference could not be shown");
      return ok;
    }, function (e) {
      console.warn("[reporting] report reference not opened", e && e.message ? e.message : e);
      if (typeof root.setStatusText === "function") root.setStatusText("The report reference could not be shown");
      return false;
    });
  }

  /** Viewer keydown (viewport-grid.js, outside text fields): true when it took the key. */
  function handleHotkey(event) {
    if (!S.editor || !event || event.defaultPrevented) return false;
    var a = hotkeyAction(event);
    if (!a) return false;
    if (root.jQuery && root.jQuery(".modal.in").length) return false;
    event.preventDefault();
    var e = S.editor;
    if (a === "dictate") e.toggleDictation();
    else if (a === "reference") { show(false); e.insertReference({ embed: false }); }
    else if (a === "image") { show(false); e.insertImage(); }
    else if (a === "focus") show(true);
    return true;
  }

  api.init = init;
  api.mountColumn = mountColumn;
  api.mountInWindow = mountInWindow;
  api.setRelatedStudies = setRelatedStudies;
  api.openDeepLink = openDeepLink;
  api.handleHotkey = handleHotkey;
  api.show = show;
  api.isOn = function () { return S.on; };
  api.editor = function () { return S.editor; };
  api.where = function () { return S.where; };
  api.adapter = function () { return S.adapter; };
  api.bridge = bridge;
  // The Findings tab's "Insert into report" (#1014, findings-panel.js): only while an editor this user may write is on screen.
  api.canInsertMeasurement = function () {
    if (!S.editor || !S.adapter || !can("report.draft", S.config)) return false;
    if (typeof S.editor.isReadOnly === "function" && S.editor.isReadOnly()) return false;
    var shell = column().shell;
    return S.where === "window" || (S.where === "column" && !!shell && shell.classList.contains("report-open"));
  };
  /** Measurement `id` (the viewer's record id) into the report at the caret, as a link. -> Promise<boolean> */
  api.insertMeasurement = function (id) {
    if (!api.canInsertMeasurement() || typeof S.adapter.getMeasurementReference !== "function") return Promise.resolve(false);
    var ref = S.adapter.getMeasurementReference(id);
    if (!ref) return Promise.resolve(false);
    return Promise.resolve(S.editor.insertReference({ embed: false, ref: ref }));
  };
  root.ViewerReporting = api;
})(typeof window !== "undefined" ? window : globalThis);
