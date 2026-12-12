// The viewer page's bootstrap and wiring (was the inline script of portal/viewer.html; #1513 moved it here unchanged so
// local/index.html, generated from viewer.html, runs the same code under a CSP without 'unsafe-inline'). A plain classic
// script: its top-level functions and `let`s are the page globals they were inline.
//
// Two modes (docs/local-viewer.md section 4):
// - the cloud viewer (portal/viewer.html): a signed-in session, /config/client, the study named by ?studyinstanceuid,
//   render-server through SBStudySource.remote(RenderSocket), the OPFS caches, QIDO priors, warming;
// - local (window.SB_MODE === "local", local/index.html): no session, no API, no render-server and no network. The local
//   shell (js/viewer/local/local-shell.js) opens files into a WasmSource and says which study to open; the client config
//   is LOCAL_CLIENT_CONFIG (view only), the priors are the source's other studies of the chosen patient, and the caches are
//   memory only (js/cache-manager.js). What needs the server is off by the source's capabilities (#1511).
const SB_LOCAL_VIEWER = window.SB_MODE === "local";
// Local mode's /config/client stand-in: view only (no write action exists without the server).
const LOCAL_CLIENT_CONFIG = Object.freeze({ Permissions: Object.freeze(["study.view"]), Local: true });
// The study the local shell opened (local mode's ?studyinstanceuid).
let localStudyUid = "";

if (!SB_LOCAL_VIEWER) {
  // Reading-group mode (?rg=<group>&ro=<org>): authenticate as the study's org with the token the worklist
  // left in THIS tab's sessionStorage (never in the URL). Must run before the first token check.
  if (window.SBReading && SBReading.installGroupViewer) SBReading.installGroupViewer(window);
  // Migrate old token format and ensure storage is initialized BEFORE first token check
  migrateOldStorageData();
  ensurePortalStateInitialized();

  var tokenResult = initAccessTokenCheck();
  if (tokenResult.error) {
    window.location = "/?showlogin";
  }
  renderLoggedInPortalUser("#active-username");
  initAccountMenu();
}

let clientConfig = null;
// Transport (WS connect/reconnect/ping/request-correlation), per-study data (related-study
// search, lazy full-metadata fetch, cross-study prefetch/cache-progress), the series
// accordion, and the multi-viewport grid + per-pane render pipeline are all owned by
// js/viewer/*.js classes - see render-socket.js, study-store.js, series-panel.js,
// viewport-controller.js, viewport-grid.js. This script is just bootstrapping/wiring.
let renderSocket = null;
// The StudySource over renderSocket (js/viewer/study-source.js, #1511): every module reads through it (injected as
// `source`), never renderSocket; server-only features check studySourceCan(...) at their entry point.
let studySource = null;
function studySourceCan(capability) {
  return !studySource || studySource.can(capability);
}
let studyStore = null;
let seriesPanel = null;
let viewportGrid = null;
// Panes on a reading station's secondary screens (#679) - see js/viewer/surface-manager.js.
let surfaceManager = null;
// What goes in which pane (#370) - see js/viewer/hanging-controller.js.
let hangingController = null;
// Session timing report for SafeBridge Admin's Viewing page - see js/viewer/viewer-metrics.js.
let viewerMetrics = null;
let cacheProgressPinnedOpen = false;
// The built-in report editor (#492 R1-07, js/viewer/viewer-reporting.js): resolves true when this viewer has one
// (then it goes into the reading station's report window or the third column), false otherwise.
let settleReporting = () => {};
const reportingReady = new Promise((resolve) => { settleReporting = resolve; });

// Verify utility functions are available
if (typeof getStoredBearerToken !== "function") {
  console.error("getStoredBearerToken not available - utils.js may not have loaded");
}
if (typeof getRenderWsHost !== "function") {
  console.error("getRenderWsHost not available - utils.js may not have loaded");
}
console.log("Viewer utility functions check complete");

function setStatusText(message) {
  $("#status-text").text(message).attr("title", message);
}

// #857: a study opens without the instances render-server couldn't read (a truncated or corrupt
// file); this says how many are left out, so a missing image is never mistaken for a complete study.
const unreadableByStudy = new Map();
document.addEventListener("sb:study-unreadable", (event) => {
  const { studyInstanceUID, unreadable } = event.detail || {};
  if (!studyInstanceUID || !Array.isArray(unreadable)) return;
  unreadableByStudy.set(studyInstanceUID, unreadable.length);
  const total = [...unreadableByStudy.values()].reduce((sum, count) => sum + count, 0);
  const studies = unreadableByStudy.size;
  const node = $("#unreadable-status");
  node.text(`${total} image${total === 1 ? "" : "s"} unreadable`);
  node.attr(
    "title",
    `${total} instance${total === 1 ? "" : "s"} in ${studies === 1 ? "this study" : `${studies} open studies`} could not be read from the archive and ${total === 1 ? "is" : "are"} not shown. Everything else opened normally. Report the study to SafeBridge support.`,
  );
  node.prop("hidden", total === 0);
});

function setWsStatus(value) {
  const node = $("#ws-status");
  node.removeClass("label-success label-danger label-warning label-default");
  if (value === "connected") {
    node.addClass("label-success");
  } else if (value === "connecting") {
    node.addClass("label-warning");
  } else if (value === "idle") {
    node.addClass("label-default");
  } else {
    node.addClass("label-danger");
  }
  node.text(value);
  updateWsStatusTooltip(value);
}

function updateWsStatusTooltip(statusValue) {
  const node = $("#ws-status");
  if (statusValue === "connected") {
    const averageMs = studySource ? studySource.getAveragePingLatencyMs() : null;
    if (averageMs === null) {
      node.attr("title", "Connected. Measuring ping/pong latency...");
    } else {
      node.attr(
        "title",
        `Connected. Avg ping/pong latency: ${averageMs} ms (${studySource.pingLatencySamplesMs.length} samples)`
      );
    }
    return;
  }

  if (statusValue === "connecting") {
    node.attr("title", "Connecting to render WebSocket... (after a drop, requests still on their way are sent again once connected)");
    return;
  }

  if (statusValue === "idle") {
    node.attr("title", "Idle - disconnected to save server resources. Reconnects on your next action.");
    return;
  }

  node.attr("title", "Disconnected from render WebSocket");
}

function getStudyUid() {
  if (SB_LOCAL_VIEWER) return localStudyUid;
  const params = getUrlParameters();
  return (params.studyinstanceuid || params.studyUid || "").trim();
}

function getCacheOptions() {
  const params = getUrlParameters();
  return {
    disableCache: params.hasOwnProperty('nocache'),
    purgeCache: params.hasOwnProperty('purgecache'),
  };
}

async function getClientConfig() {
  try {
    const data = await request("/config/client", { isApi: true });
    clientConfig = data;
    // The notes indicator shows only with worklist.notes, known from here on (#1015).
    if (window.SBStudyNotes) SBStudyNotes.render();
    // Admin menu entries by permission (data-perm in the navbar); the billing check below may hide more.
    applyPermissionVisibility(document.getElementById("nav-admin"), clientConfig);
    if (!hasPerm("org.admin", clientConfig)) {
      return;
    }

    try {
      const serverConfig = await request("/config", { isApi: true });
      if (!serverConfig?.modules?.patient_billing) {
        $("#nav-billing").addClass("hidden");
        $("#nav-patient-info").addClass("hidden");
      }
    } catch (e) {
      console.error("Error loading billing module config:", e);
      $("#nav-billing").addClass("hidden");
      $("#nav-patient-info").addClass("hidden");
    }
  } catch (error) {
    console.error("Error getting client config:", error);
  }
}

function formatDate(yyyymmdd) {
  if (!yyyymmdd || yyyymmdd.length !== 8) return yyyymmdd || "";
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
}

// Study Date/Description are deliberately left out here - with multiple studies/viewports
// now on screen at once (see the series accordion and each pane's own HUD), a single "the"
// study date/description in this bar would be ambiguous about which study it refers to.
// Patient identity (name/ID/sex/DOB) is the same across every related study, so it's the
// only thing that still makes sense to show once, globally, here.
function renderStudyMeta(metadata) {
  const rows = [];
  if (metadata.PatientName) rows.push(["name", "Patient", metadata.PatientName]);
  if (metadata.PatientID) rows.push(["id", "ID", metadata.PatientID]);
  if (metadata.PatientSex) rows.push(["sex", "Sex", metadata.PatientSex]);
  if (metadata.PatientBirthDate) rows.push(["dob", "DOB", formatDate(metadata.PatientBirthDate)]);
  if (metadata.AccessionNumber) rows.push(["accession", "Accession", metadata.AccessionNumber]);

  // The name's title is everything: sex and accession leave the row when space is short (#947, ToolbarOverflow),
  // the name may truncate; name, ID and DOB always show.
  const all = rows.map(([, label, value]) => `${label}: ${value}`).join("\n");
  const html = rows.map(([key, label, value]) => {
    const safeValue = escapeHtml(value);
    const title = key === "name" ? escapeHtml(all) : safeValue;
    return `<div class='meta-item' data-meta='${key}'><span class='meta-label'>${label}:</span><span class='meta-value' title='${title}'>${safeValue}</span></div>`;
  }).join("");
  $("#patient-info-meta").html(html);
  renderStudyCompleteness();
  SBStudyNotes.render();
}

// For the study notes indicator (#890, js/viewer/study-notes.js): which study it is about, as the panes' HUDs
// name a study other than the opened one (ViewportGrid._updatePriorLabels).
function describeStudyForNotes(uid) {
  const metadataOf = (studyUid) => (studyStore.getEntry(studyUid) || {}).metadata || {};
  const metadata = metadataOf(uid);
  const label = uid === getStudyUid() ? "" : ViewportGrid.priorLabel(metadata.StudyDate, metadataOf(getStudyUid()).StudyDate);
  return { label, title: [label || formatDate(metadata.StudyDate), metadata.StudyDescription].filter(Boolean).join(" ") };
}

// The study against its source PACS (#713, js/source-sync.js): one short line after the patient details
// while images are still arriving, being retrieved, or missing; nothing when complete or never compared.
// From the study record's `_completeness` (GET /bucket/:study/metadata), which can answer before or after
// the render-server metadata that fills the rest of the bar - so it is kept and re-applied by renderStudyMeta.
// Inside #patient-info-bar, so the secondary windows' mirrored toolbar row (#706) shows it too.
let studyCompleteness = null;
function renderStudyCompleteness(completeness) {
  if (completeness !== undefined) studyCompleteness = completeness;
  $("#study-completeness").remove();
  const display = SBSourceSync.completenessDisplay(studyCompleteness);
  if (!display) return;
  const item = $("<div id='study-completeness' class='meta-item study-completeness'></div>")
    .addClass(display.cls)
    .attr("title", display.title);
  item.append($("<span class='glyphicon' aria-hidden='true'></span>").addClass(display.icon));
  item.append($("<span class='meta-value'></span>").text(display.text));
  $("#patient-info-meta").append(item);
}

// A reading station's primary window (#700, #706): its viewer windows open and close as one set. It closes,
// with its secondary windows (SurfaceManager.closeAll), when the main window broadcasts close on sb-station
// (logout, org switch, ended session) or calls sbStationClose, when the user closes a secondary window
// (SurfaceManager's poll -> onStationClose), and when the main window (the worklist that opened it) is
// closed - checked every second, where only `closed === true` counts: a worklist that reloads or navigates
// is not a close. Its own pagehide is no signal (a close and the next study's navigation look the same); the
// secondary windows watch this window's `closed` and close themselves.
let stationClosing = false;
function closeStation(reason) {
  if (stationClosing) return;
  stationClosing = true;
  console.info(`[station] closing the viewer windows: ${reason}`);
  try {
    if (surfaceManager) surfaceManager.closeAll();
  } catch (error) {
    console.warn("[station] closing secondary windows failed", error);
  }
  // Windows of the set this page holds no reference to hear it on sb-station (the main window already
  // broadcast when it is the one closing them).
  if (reason !== "main window") SBReadingStation.closeStationWindows([], window);
  window.close();
}

function wireStationWindow() {
  if (!document.body.classList.contains("station-viewer")) return;
  // The main window calls this directly when it still holds this window; the channel covers the rest.
  window.sbStationClose = () => closeStation("main window");
  SBReadingStation.listenForClose(window, () => closeStation("main window"));
  // Kept now: Chrome sets window.opener to null once the main window is closed (SBReadingStation.mainWindowClosed).
  const main = window.opener;
  setInterval(() => {
    if (SBReadingStation.mainWindowClosed(main)) closeStation("worklist window closed");
  }, 1000);
}

// Representative render-resolution shim for StudyStore's background prefetch tasks (which
// have no viewport of their own to size against) - the active pane if there is one, else the
// first pane. Per-pane on-screen renders always size against their own real viewport-area via
// ViewportController.getViewportSize(), not this.
function getViewportSize() {
  return viewportGrid ? viewportGrid.getPrimaryViewportSize() : { width: 512, height: 512 };
}

// Loads the study named by the studyinstanceuid query param into the panes its hanging protocol
// says (#370, js/viewer/hanging-controller.js), then finds and lists related studies (exact
// PatientID + DOB match) in the series accordion; the relevant one fills the panes reserved for a prior.
async function loadCurrentStudyAndRelated() {
  const studyUid = getStudyUid();
  if (!studyUid) {
    // Not an error: a tab landing here with no study param (typing the URL by hand, a stale
    // bookmark) shows an idle state rather than a jarring initialization error.
    setStatusText("Ready");
    return;
  }

  // pageNavigationStart is 0, not performance.now(): performance.now() is already measured
  // relative to performance.timeOrigin (this page's navigation start), so passing 0 here
  // makes getOrLoadStudy's Init timing measure from navigation start rather than from
  // whenever this async function happens to run - i.e. it covers full page load + JS boot +
  // WS connect too, which is real latency the user experiences after clicking "View" on the
  // study list (there's no way to capture that actual click timestamp across the page
  // navigation).
  const pageNavigationStart = 0;
  if (studySourceCan("server")) SBStudyNotes.show(studyUid);
  // Related-study search in parallel with the study's own metadata (#419): the patient keys
  // come from the study's database record, which answers in one quick REST call, whereas the
  // render-server's metadata waits for the study's files (the whole archive, on a cold open).
  // Reading station (#691): whether this is the station's primary window, and its sections. Settled
  // alongside the metadata; bounded so a stuck permission query never holds up the first image.
  const stationDecision = viewerStationDecision();
  // At most 800 ms from now without a cached copy, and never an error (js/viewer/hanging-protocol-client.js).
  const protocolsPromise = hangingController.store.load();
  const priorSearchStartedAt = performance.now();
  // Local mode (#1513): no study record and no QIDO; the priors are the source's other studies of the chosen patient.
  const priorsPromise = SB_LOCAL_VIEWER ? Promise.resolve(localRelatedStudies(studySource)) : remoteStudyRecordAndPriors(studyUid);
  console.time("[viewer] metadata fetch");
  // `coldstart` (benchmark runs, see env/scripts/viewer-bench): measure this open cold.
  const entry = await studyStore.getOrLoadStudy(studyUid, pageNavigationStart, { coldStart: "coldstart" in getUrlParameters() });
  console.timeEnd("[viewer] metadata fetch");

  renderStudyMeta(entry.metadata);
  viewportGrid.setCurrentStudy(entry.studyInstanceUID);
  studyStore.initializeStudyPrefetchQueue(entry);

  // The hanging protocol's layout and panes (#370), fitted to the reading station's sections (#691, #1030: the protocol
  // decides every window's layout; the station gives the sections and their true-size calibration).
  const decision = await stationDecision;
  console.log("[viewer] hanging the study");
  const { initial: initialMainPromise } = await hangingController.open({ entry, protocols: protocolsPromise, decision });

  studyStore.runQueue().catch((error) => {
    console.warn("[viewer] prefetch queue failed", error && error.message ? error.message : error);
  });
  studyStore.runLosslessQueue().catch((error) => {
    console.warn("[viewer] lossless prefetch queue failed", error && error.message ? error.message : error);
  });

  let relatedStudies = [{
    studyInstanceUID: entry.studyInstanceUID,
    studyDate: entry.metadata.StudyDate || "",
    studyTime: entry.metadata.StudyTime || "",
    studyDescription: entry.metadata.StudyDescription || "",
    modalities: entry.metadata.Modality ? [entry.metadata.Modality] : [],
    accessionNumber: entry.metadata.AccessionNumber || "",
  }];

  // Click target for any thumbnail in the accordion (current study or a related one) - loads
  // it into whichever pane is currently active/selected, per the multi-viewport click-target
  // rule (drag-and-drop, wired in ViewportGrid, targets any pane regardless of selection).
  seriesPanel.onThumbnailClick = ({ studyUid: clickedStudyUid, seriesIndex, viewRequestedAt }) => {
    viewportGrid.activateSeriesInPane(viewportGrid.activeIndex, clickedStudyUid, seriesIndex, viewRequestedAt).catch((error) => {
      console.error(error);
      setStatusText(error.message || "Failed to load series");
    });
  };

  // Render the current study's own thumbnails right away - don't gate them on the
  // related-study search below, a genuine REST round trip that has nothing to do with this
  // study's own series (SeriesPanel.render() is safe to call again once/if that search
  // actually finds priors: it fully rebuilds the panel, and re-expanding the current study
  // just hits getOrLoadStudy's own dedup path, no duplicate fetch - see _onExpand's doc).
  // Awaiting the search first made thumbnails lag behind an already-showing (cached) image.
  seriesPanel.render(studyUid, relatedStudies);

  // Secondary screens (#679): a no-op unless this window is a reading station's primary viewer.
  // What waits for the related search below (a surface shows the relevant prior when there is one) is reserved.
  let settleRelated = () => {};
  startSurfaces(entry, new Promise((resolve) => { settleRelated = resolve; }), decision);

  try {
    // Normally already resolved (started before the metadata request above); falls back to
    // the metadata's own patient keys if the early lookup didn't work.
    let searched = await priorsPromise;
    if (searched == null && entry.metadata.PatientID && entry.metadata.PatientBirthDate) {
      searched = await studyStore.searchRelatedStudies(entry.metadata.PatientID, entry.metadata.PatientBirthDate);
    }
    if (searched) {
      // `searched` includes this study itself.
      if (viewerMetrics) viewerMetrics.markPriorSearch(performance.now() - priorSearchStartedAt, Math.max(0, searched.length - 1));
      if (searched.length > 0) {
        relatedStudies = searched;
        seriesPanel.render(studyUid, relatedStudies);
      }
    }
  } catch (error) {
    console.warn("[viewer] related-study search failed", error && error.message ? error.message : error);
  }
  settleRelated(relatedStudies);
  // The Report panel's Priors tab (#492, js/viewer/report-panel.js).
  if (window.ReportPanel && ReportPanel.setRelatedStudies) ReportPanel.setRelatedStudies(relatedStudies);
  // The report editor's Priors tab (#492 R1-07).
  if (window.ViewerReporting) ViewerReporting.setRelatedStudies(relatedStudies);
  // The panes reserved for a prior (#370). Not awaited: a cold prior can take a while, and nothing below needs it.
  hangingController.relatedSettled(relatedStudies);

  await initialMainPromise;
  // `?ref=<reportId>:<refId>` (a smart reference in a report, #492): shown in the active pane once the study is.
  reportingReady.then((on) => (on ? ViewerReporting.openDeepLink(window.location.search) : false)).catch(() => {});
}

// The study record (GET /bucket/:study/metadata, for its source completeness) and, from its patient keys, the related
// studies (QIDO): the cloud viewer only.
function remoteStudyRecordAndPriors(studyUid) {
  const studyRecordPromise = request("/bucket/" + encodeURIComponent(studyUid) + "/metadata", { isApi: true, logoutOnUnauthorized: false, alertOnError: false });
  studyRecordPromise.then((doc) => renderStudyCompleteness((doc && doc._completeness) || null)).catch(() => {});
  return studyRecordPromise
    .then((doc) => {
      const first = (value) => (Array.isArray(value) ? value[0] : value);
      const patientId = first(doc && doc.T00100020);
      const birthDate = first(doc && doc.T00100030);
      return patientId && birthDate ? studyStore.searchRelatedStudies(patientId, birthDate) : null;
    })
    .catch(() => null);
}

// Local mode: the chosen patient's studies in the opened files (WasmSource studies(), newest first), shaped as
// StudyStore.searchRelatedStudies answers (this study included).
function localRelatedStudies(source) {
  const studies = source && typeof source.studies === "function" ? source.studies() : [];
  return studies.map((s) => ({
    studyInstanceUID: s.studyUid,
    studyDate: s.date || "",
    studyTime: "",
    studyDescription: s.description || "",
    modalities: Array.isArray(s.modalities) ? s.modalities : [],
    accessionNumber: "",
    seriesCount: 0,
    instanceCount: s.instanceCount || 0,
  }));
}

// SurfaceManager.decide() for this window, or null (no station code, not the primary window, or it
// took longer than 2 s - SurfaceManager.start then decides again by itself).
function viewerStationDecision() {
  if (typeof SurfaceManager === "undefined" || !window.SBReadingStation || window.name !== SBReadingStation.PRIMARY_WINDOW) return Promise.resolve(null);
  return Promise.race([
    SurfaceManager.decide(SBReadingStation, window).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
  ]);
}

// Panes on the reading station's secondary screens (#679, js/viewer/surface-manager.js), and where the report
// editor goes (#492 R1-07): the station's report window when it has a report section, else the third column.
// Waits for the client config (reportingReady): whether reporting is on decides whether a report window opens.
function startSurfaces(entry, related, decision) {
  reportingReady.then((reporting) => {
    if (typeof SurfaceManager === "undefined" || !window.SBReadingStation) {
      if (reporting) ViewerReporting.mountColumn();
      return;
    }
    // The org's built-in reporting opens the station's report window; the editor in it needs the user's access.
    const reportWindow = !!(window.ViewerReporting && ViewerReporting.reportingOn(clientConfig));
    try {
      surfaceManager = new SurfaceManager({
        grid: viewportGrid,
        studyStore,
        source: studySource,
        // The station resolved only after the open ("Allow window management", or decided by SurfaceManager itself):
        // the protocol is fitted to its sections now (#1030).
        onResolved: (resolved) => hangingController.stationResolved(resolved),
        // A secondary window the user closed closes the set (#706).
        onStationClose: (reason) => closeStation(reason),
        reporting: reportWindow,
        // Each time the report window is ready for this study (first open, re-adoption, a reload of it).
        onReportWindow: reporting ? (api) => ViewerReporting.mountInWindow(api) : null,
      });
      surfaceManager.start({ entry, related, decision, hanging: hangingController.surfaceInput }).catch((error) => {
        console.warn("[viewer] secondary screens failed", error && error.message ? error.message : error);
      });
      // No report window (no station, no report section, blocked): the editor is a column of this window.
      if (reporting) surfaceManager.reportWindowReady().then((api) => { if (!api) ViewerReporting.mountColumn(); });
    } catch (error) {
      console.warn("[viewer] secondary screens failed", error && error.message ? error.message : error);
      if (reporting) ViewerReporting.mountColumn();
    }
  });
}

$(document).ready(function () {
  $("#perform-logout").on("click", function () {
    removeAccessToken();
  });
  $("#rb-account-logout").on("click", function (event) {
    event.preventDefault();
    document.querySelector("#perform-logout a").click();
  });
  wireStationWindow();

  // Not history.back(): Back only rewinds whatever the last history entry was (a PDF iframe's
  // previous document, a hash link, a prior study), which took several clicks or landed on a
  // different item in the viewport. Instead, jump straight to the study list's own entry with
  // the Navigation API (entries() lists only this tab's same-origin top-level entries, so
  // iframe noise isn't in it) - a traversal, so the list comes back from bfcache with its
  // infinite-scroll pages and scroll position intact. If the list isn't in this tab's
  // history (viewer opened in a new tab) or the API is missing, navigate forward to the
  // referrer: the list keeps its search/sort in its URL (index.html replaceState), so that
  // restores the same filters, just not the scroll position.
  $("#nav-studies-link").on("click", function (event) {
    // A reading station's primary window has no navbar (#700): the main window is the worklist there.
    try {
      if (window.navigation && typeof window.navigation.entries === "function") {
        const current = window.navigation.currentEntry;
        const listEntry = window.navigation.entries()
          .filter((entry) => current && entry.index < current.index && entry.url)
          .reverse()
          .find((entry) => {
            const path = new URL(entry.url).pathname.replace(/\/+$/, "");
            return path === "/portal/index.html" || path === "/portal";
          });
        if (listEntry) {
          event.preventDefault();
          window.navigation.traverseTo(listEntry.key).committed
            .catch(() => window.location.assign(listEntry.url));
          return;
        }
      }
      const referrerUrl = document.referrer ? new URL(document.referrer) : null;
      const referrerPath = referrerUrl ? referrerUrl.pathname.replace(/\/+$/, "") : "";
      if (referrerUrl && referrerUrl.origin === window.location.origin &&
        (referrerPath === "/portal/index.html" || referrerPath === "/portal")) {
        event.preventDefault();
        window.location.assign(referrerUrl.href);
      }
    } catch (error) {
      console.error("Error checking referrer for Studies navigation:", error);
    }
  });

  $(window).on("beforeunload", function () {
    if (studySource) studySource.teardownForUnload();
  });

  $("#cache-progress-trigger").on("click", function (event) {
    event.preventDefault();
    event.stopPropagation();
    cacheProgressPinnedOpen = !cacheProgressPinnedOpen;
    $("#cache-progress-shell").toggleClass("open", cacheProgressPinnedOpen);
  });

  $(document).on("click", function () {
    if (!cacheProgressPinnedOpen) return;
    cacheProgressPinnedOpen = false;
    $("#cache-progress-shell").removeClass("open");
  });

  $("#cache-progress-shell").on("click", function (event) {
    event.stopPropagation();
  });

  if (SB_LOCAL_VIEWER) {
    showLocalSourceStatus();
    // Local mode (#1513): the shell opens files into a WasmSource and resolves once a study is chosen; the viewer is
    // built only then (it reads through that source). The client config is the local view-only one.
    SBLocalShell.start({ setStatus: setStatusText })
      .then(({ source, studyUid }) => {
        localStudyUid = studyUid;
        clientConfig = LOCAL_CLIENT_CONFIG;
        startViewer(source);
        return initAfterClientConfig();
      })
      .catch((error) => {
        console.error("Local viewer failed to start:", error);
        setStatusText((error && error.message) || "Failed to open the files");
      });
    return;
  }

  // Fire-and-forget: keep the Admin nav filtering off the critical render path.
  // The reading bar (#385) needs the client config's Reading block; it stays inert unless
  // Reading.enabled, and viewing never depends on it.
  getClientConfig().catch((error) => console.error("Error initializing client config:", error)).then(initAfterClientConfig);

  renderSocket = new RenderSocket();
  startViewer(SBStudySource.remote(renderSocket));
});

// What waits for the client config: the reading bar, key images, findings, the working set and reporting.
function initAfterClientConfig() {
  try {
    if (window.ReadingBar && clientConfig && studySourceCan("server")) ReadingBar.init({ config: clientConfig, studyUid: getStudyUid() });
  } catch (error) {
    console.error("Error initializing reading bar:", error);
  }
  // Key images (#371): star on the pane HUD, K, thumbnail right-click, filmstrip; only with study.key_images.
  try {
    if (window.KeyImages && clientConfig) KeyImages.init({ config: clientConfig, studyUid: getStudyUid(), grid: viewportGrid, studyStore });
  } catch (error) {
    console.error("Error initializing key images:", error);
  }
  // The sidebar's Findings tab (#1014): key images (above) and every measurement of the study.
  try {
    if (window.SBFindingsPanel) SBFindingsPanel.init({ config: clientConfig, studyUid: getStudyUid(), grid: viewportGrid, studyStore });
  } catch (error) {
    console.error("Error initializing the findings panel:", error);
  }
  // Measurements as working copies and stored GSPS (#364 R3-02, #881), then the working set that autosaves them and the
  // key images per user and study, Save to study and the status line (study.key_images or report.draft).
  try {
    if (window.SBMeasurementSave && clientConfig && studySourceCan("server")) SBMeasurementSave.init({ studyUid: getStudyUid(), grid: viewportGrid, studyStore });
    if (window.SBStudyWorkspace && clientConfig && studySourceCan("server")) SBStudyWorkspace.init({ config: clientConfig, studyUid: getStudyUid() });
  } catch (error) {
    console.error("Error initializing the working set:", error);
  }
  // The built-in report editor (#492 R1-07) takes the Report panel's column; without it the panel is as before.
  const reportingServer = studySourceCan("server");
  const reporting = window.ViewerReporting && clientConfig && reportingServer
    ? ViewerReporting.init({ config: clientConfig, studyUid: getStudyUid(), grid: viewportGrid, studyStore })
    : Promise.resolve(false);
  return reporting.catch(() => false).then((on) => {
    settleReporting(on);
    if (on) return;
    try {
      if (window.ReportPanel && clientConfig && reportingServer) ReportPanel.init({ config: clientConfig, studyUid: getStudyUid() });
    } catch (error) {
      console.error("Error initializing report panel:", error);
    }
  });
}

// Local mode: no render socket; the status label says where the images come from.
function showLocalSourceStatus() {
  $("#ws-status").removeClass("label-success label-danger label-warning").addClass("label-default").text("Local files")
    .attr("title", "Images are read from files on this computer. Nothing is uploaded.");
}

// Builds the viewer over `source` (the cloud viewer's remote source, or local mode's WasmSource) and opens the study.
function startViewer(source) {
  studySource = source;
studySource.on("status", (value) => setWsStatus(value));
studySource.on("ping", () => updateWsStatusTooltip("connected"));
// The server ended this session (signed out elsewhere, revoked, expired; #407): sign out here too.
studySource.on("session-ended", () => removeAccessToken());
studySource.on("ready", () => {
  if (studyStore) studyStore.runQueue().catch((error) => {
    console.warn("[viewer] prefetch queue resume failed", error && error.message ? error.message : error);
  });
  if (studyStore) studyStore.runLosslessQueue().catch((error) => {
    console.warn("[viewer] lossless prefetch queue resume failed", error && error.message ? error.message : error);
  });
});
studyStore = new StudyStore(studySource);
viewerMetrics = new ViewerMetrics({ studyUid: getStudyUid(), studyStore, source: studySource });
if (viewerMetrics.enabled) studyStore.metrics = viewerMetrics;
seriesPanel = new SeriesPanel(studyStore, "#studies-accordion");
// The toolbar row (#947): what does not fit goes into More tools.
window.toolbarOverflow = new ToolbarOverflow({ root: document.getElementById("patient-info-bar"), win: window });

viewportGrid = new ViewportGrid({
  container: "#viewport-grid",
  template: document.getElementById("viewport-pane-template"),
  studyStore,
  source: studySource,
  seriesPanel,
  // Called on every selection change, scroll ticks too; the notes indicator only reacts to another study.
  // Notes are an API feature: none for a StudySource without the server (#1511).
  onActiveControllerChanged: (controller) => studySourceCan("server") && SBStudyNotes.show((controller && controller.studyEntry && controller.studyEntry.studyInstanceUID) || getStudyUid()),
});
SBStudyNotes.init({ describeStudy: describeStudyForNotes, canView: () => studySourceCan("server") && hasPerm("worklist.notes", clientConfig) });
// Local mode (#1513): built-in protocols + the user's own in localStorage, never the API.
const hangingStore = SBHangingProtocols.createStore(SB_LOCAL_VIEWER ? { local: true } : undefined);
hangingController = new HangingController({
  grid: viewportGrid,
  studyStore,
  store: hangingStore,
  setStatus: setStatusText,
  getSurfaceManager: () => surfaceManager,
  $menu: $("#protocol-select-menu"),
  onSave: () => SBHangingDialogs.openSave({ store: hangingStore, controller: hangingController, canOrg: hasPerm("viewer.protocols_org", clientConfig), setStatus: setStatusText }),
  onManage: () => SBHangingDialogs.openManage({ store: hangingStore }),
});

// Use IIFE to handle async initialization (matches portal/index.html pattern)
let pageLeaving = false;
// Both: the beforeunload handler above closes the render socket, before pagehide fires.
window.addEventListener("beforeunload", () => { pageLeaving = true; }, { capture: true });
window.addEventListener("pagehide", () => { pageLeaving = true; });
(async function initializeViewer() {
  try {
    const cacheOpts = getCacheOptions();
    console.time("[viewer] total init");
    console.time("[viewer] opfs cache init");

    if (cacheOpts.disableCache) {
      opfsCache.disableCache();
      opfsVolumeCache.disableCache();
      opfsThumbnailCache.disableCache();
    }

    const opfsInitStartedAt = performance.now();
    // OPFS init and the WebSocket connect don't depend on each other - run them together (#419).
    const opfsReady = Promise.all([opfsCache.init(cacheOpts.purgeCache), opfsVolumeCache.init(cacheOpts.purgeCache), opfsThumbnailCache.init(cacheOpts.purgeCache)])
      .then(() => {
        viewerMetrics.markDuration("opfs_init_ms", performance.now() - opfsInitStartedAt);
        console.timeEnd("[viewer] opfs cache init");
      });
    console.time("[viewer] connectWebSocket");
    const wsConnectStartedAt = performance.now();
    // A few tries before the open fails: one dropped handshake is not a failed load (#856).
    const wsReady = studySource.connect({ attempts: 3 }).then(() => {
      viewerMetrics.markDuration("ws_connect_ms", performance.now() - wsConnectStartedAt);
      console.timeEnd("[viewer] connectWebSocket");
    });
    await Promise.all([opfsReady, wsReady]);
    // #680: this page is the browser-cache writer while open; it warms the studies the worklist
    // hands it (js/study-warmer.js) once its own queues are idle.
    if (typeof SBViewerWarm !== "undefined") SBViewerWarm.start({ studyStore, source: studySource, openStudyUid: getStudyUid() });
    await loadCurrentStudyAndRelated();
    console.timeEnd("[viewer] total init");
  } catch (error) {
    // The window closing or navigating mid-load drops the render socket: leaving, not a failed load.
    if (pageLeaving) return;
    console.error("Initialization error:", error);
    if (viewerMetrics) viewerMetrics.markLoadFailed();
    setStatusText(error.message || "Failed to initialize viewer");
  }
})();
}
