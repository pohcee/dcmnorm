// The viewer's bootstrap and wiring, over the markup mount() (src/index.js) put in place.
//
// One entry point: startViewer(source, studyUid) -> teardown(). DcmnormViewer.start (src/start.js) opens the user's files
// (or a host's provider) through the open shell (src/viewer/open-shell.js) into a WasmSource and calls it with the
// study to open. A host opens its own StudySource through the same session: DcmnormViewer.start({ source }) (a
// StudySource, or { kind, options } of a kind it registered with DVStudySource.register, study-source.js), so its plugins,
// sink and branding apply; it does not call startViewer itself.
// The client config is VIEWER_CLIENT_CONFIG (view only, plus key images when the session's sink can store a KOS) unless the
// host sets its own; the priors are the source's other studies of the open patient (source.studies()); the caches are
// memory only (src/viewer/lib/cache-manager.js). What a source cannot do is off by its capabilities.
(function (DV, $) {

// The client config: view only (no write action needs a server here). A host may set DV.clientConfig before startViewer.
const VIEWER_CLIENT_CONFIG = Object.freeze({ Permissions: Object.freeze(["study.view"]), Local: true });
let clientConfig = VIEWER_CLIENT_CONFIG;
// The config the viewer runs with when the host set none: view only, plus key images when the session's sink can store a KOS.
function viewerClientConfig(sink) {
  const kos = !!(sink && sink.capabilities && typeof sink.capabilities.has === "function" && sink.capabilities.has("kos"));
  return { ...VIEWER_CLIENT_CONFIG, Permissions: [...VIEWER_CLIENT_CONFIG.Permissions, ...(kos ? ["study.key_images"] : [])] };
}
const RELATED_RETRY_MS = 5000;
// The study to open (set by whoever calls startViewer).
let openStudyUid = "";

// Every module reads through this StudySource (study-source.js), injected as `source`; features a source may not
// have check studySourceCan(...) at their entry point. The host's feature plugins (spec section 5.4) gate the same way:
// DcmnormViewer.can(name) is whether the host gave one, and each has its consumer: protocolStore the hanging-protocol
// store (below), registrationStore the registration save (registration-controller.js), reporting hides the Report tab
// (report-tab.js), identity is who saves (identity.js DVIdentity.forSession). Saving itself goes through the session's
// sink (DcmnormViewer.sink(), study-save.js); none hides every save action.
let studySource = null;
function studySourceCan(capability) {
  if (DV.DcmnormViewer && DV.DcmnormViewer.PLUGINS.includes(capability)) return DV.DcmnormViewer.can(capability);
  return !studySource || studySource.can(capability);
}
// The session that runs: startViewer makes one, its teardown ends it. What waits for an answer asks live() afterwards
// before it writes to the page or to the variables here: both may be the next session's by then, or nobody's.
let session = null; // { live(), say(text, owner) }
let studyStore = null;
let seriesPanel = null;
let viewportGrid = null;
// Panes on a reading station's secondary screens - see src/viewer/surface-manager.js. Only with a station host.
let surfaceManager = null;
// What goes in which pane - see src/viewer/hanging-controller.js.
let hangingController = null;
// What a study that is still coming in changes and says - see src/viewer/study-arrival.js. Only with a source that tells.
let studyArrival = null;
// What the host is told of how far the study has come - see src/viewer/load-events.js.
let loadEvents = null;
let cacheProgressPinnedOpen = false;

// owner: whoever wrote this status (any object), so it can take back only its own (clearStatusTextOf); any other write,
// owned or not, makes the status no longer theirs.
let statusTextOwner = null;
function setStatusText(message, owner = null) {
  $("#status-text").text(message).attr("title", message);
  statusTextOwner = owner;
}
// Clears the status only while it is still the one `owner` wrote.
function clearStatusTextOf(owner) {
  if (owner != null && statusTextOwner === owner) setStatusText("");
}

// a study opens without the instances the source couldn't read (a truncated or corrupt file); this says how many
// are left out, so a missing image is never mistaken for a complete study.
const unreadableByStudy = new Map();
// A saved object joined a study (StudyStore.reloadStudyMetadata): that study's thumbnails only.
function onStudyMetadataChanged(event) {
  if (!event.detail) return;
  if (viewportGrid) viewportGrid.reindexStudySeries(event.detail.studyInstanceUID, event.detail.seriesRemap);
  if (hangingController) hangingController.remapStudySeries(event.detail.studyInstanceUID, event.detail.seriesRemap);
  if (surfaceManager) surfaceManager.remapStudySeries(event.detail.studyInstanceUID, event.detail.seriesRemap);
  if (seriesPanel) seriesPanel.refreshStudy(event.detail.studyInstanceUID);
}

// A StudyArrival for the open session, or null. `decision`: the reading station's, for a study that had nothing to lay out.
function watchArrival({ live, decision }) {
  if (typeof studySource.studyState !== "function") return null;
  const hanging = hangingController;
  return new DV.StudyArrival({
    source: studySource, studyStore, grid: viewportGrid, seriesPanel, hanging, studyUid: getStudyUid(),
    onFirstSeries: (entry) => {
      hanging.open({ entry, protocols: hanging.store.load(), decision }).then(({ initial }) => {
        if (live()) hanging.relatedKnown();
        return initial;
      }).catch((error) => console.warn("[hanging] the study could not be hung", error && error.message ? error.message : error));
    },
  });
}

function onStudyUnreadable(event) {
  const { studyInstanceUID, unreadable } = event.detail || {};
  if (!studyInstanceUID || !Array.isArray(unreadable)) return;
  unreadableByStudy.set(studyInstanceUID, unreadable.length);
  const total = [...unreadableByStudy.values()].reduce((sum, count) => sum + count, 0);
  const studies = unreadableByStudy.size;
  const node = $("#unreadable-status");
  node.text(`${total} image${total === 1 ? "" : "s"} unreadable`);
  node.attr(
    "title",
    `${total} instance${total === 1 ? "" : "s"} in ${studies === 1 ? "this study" : `${studies} open studies`} could not be read and ${total === 1 ? "is" : "are"} not shown. Everything else opened normally.`,
  );
  node.prop("hidden", total === 0);
}

// The source's connection state (a remote source's "status" events; the WasmSource has none: showLocalSourceStatus).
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
    node.attr("title", averageMs === null ? "Connected." : `Connected. Avg ping/pong latency: ${averageMs} ms (${studySource.pingLatencySamplesMs.length} samples)`);
    return;
  }
  if (statusValue === "connecting") {
    node.attr("title", "Connecting... (after a drop, requests still on their way are sent again once connected)");
    return;
  }
  if (statusValue === "idle") {
    node.attr("title", "Idle - disconnected to save resources. Reconnects on your next action.");
    return;
  }
  node.attr("title", "Disconnected");
}

function getStudyUid() {
  return openStudyUid;
}

function getCacheOptions() {
  const params = DV.getUrlParameters();
  return {
    disableCache: params.hasOwnProperty("nocache"),
    purgeCache: params.hasOwnProperty("purgecache"),
  };
}

const formatDate = (yyyymmdd) => DVDateFormat.format(yyyymmdd);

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

  // The name's title is everything: sex and accession leave the row when space is short (ToolbarOverflow),
  // the name may truncate; name, ID and DOB always show.
  const all = rows.map(([, label, value]) => `${label}: ${value}`).join("\n");
  const html = rows.map(([key, label, value]) => {
    const safeValue = DV.escapeHtml(value);
    const title = key === "name" ? DV.escapeHtml(all) : safeValue;
    return `<div class='meta-item' data-meta='${key}'><span class='meta-label'>${label}:</span><span class='meta-value' title='${title}'>${safeValue}</span></div>`;
  }).join("");
  $("#patient-info-meta").html(html);
}

// Representative render-resolution shim for StudyStore's background prefetch tasks (which
// have no viewport of their own to size against) - the active pane if there is one, else the
// first pane. Per-pane on-screen renders always size against their own real viewport-area via
// ViewportController.getViewportSize(), not this.
function getViewportSize() {
  return viewportGrid ? viewportGrid.getPrimaryViewportSize() : { width: 512, height: 512 };
}

// Loads the open study into the panes its hanging protocol says (src/viewer/hanging-controller.js), then lists the
// related studies (the source's other studies of the patient) in the series accordion; the relevant one fills the panes
// reserved for a prior.
async function loadCurrentStudyAndRelated({ live, say, laidOut }) {
  const studyUid = getStudyUid();
  if (!studyUid) {
    say("Ready");
    return;
  }

  // pageNavigationStart is 0: performance.now() is already relative to this page's navigation start, so the study's Init
  // timing covers the whole page load.
  const pageNavigationStart = 0;
  // Reading station: whether this is the station's primary window, and its sections. Only with a station host.
  const stationDecision = viewerStationDecision();
  // Built-in protocols plus the user's own (src/viewer/hanging-protocol-client.js, localStorage); never rejects.
  const protocolsPromise = hangingController.store.load();
  console.time("[viewer] metadata fetch");
  // `coldstart` (benchmark runs): measure this open cold.
  const entry = await studyStore.getOrLoadStudy(studyUid, pageNavigationStart, { coldStart: "coldstart" in DV.getUrlParameters() });
  console.timeEnd("[viewer] metadata fetch");
  if (!live()) return;

  renderStudyMeta(entry.metadata);
  viewportGrid.setCurrentStudy(entry.studyInstanceUID);
  studyStore.initializeStudyPrefetchQueue(entry);

  // The hanging protocol's layout and panes, fitted to the reading station's sections when there is one.
  const decision = await stationDecision;
  if (!live()) return;
  studyArrival = watchArrival({ live, decision });
  console.log("[viewer] hanging the study");
  const { initial: initialMainPromise } = await hangingController.open({ entry, protocols: protocolsPromise, decision });
  if (!live()) return;
  if (studyArrival) studyArrival.refresh();
  laidOut.resolve();
  if (loadEvents) loadEvents.laidOut(entry.metadata.series.reduce((n, series) => n + series.instances.length, 0));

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
      say(error.message || "Failed to load series");
    });
  };

  // The current study's own thumbnails right away; the panel is rendered again with the priors below.
  seriesPanel.render(studyUid, relatedStudies);

  // Secondary screens: a no-op unless a station host made this window a reading station's primary viewer.
  // What waits for the related studies below (a surface shows the relevant prior when there is one) is reserved.
  let settleRelated = () => {};
  startSurfaces(entry, new Promise((resolve) => { settleRelated = resolve; }), decision);

  const take = (related) => {
    if (related.length > 0) {
      relatedStudies = related;
      if (typeof studySource.related === "function") seriesPanel.addStudies(relatedStudies);
      else seriesPanel.render(studyUid, relatedStudies);
    }
    settleRelated(relatedStudies);
    // The panes reserved for a prior. Not awaited: a cold prior can take a while, and nothing below needs it.
    hangingController.relatedSettled(relatedStudies);
  };
  if (typeof studySource.related === "function") lookForRelated({ live, entry, take });
  else take(sourceRelatedStudies(studySource));

  await initialMainPromise;
}

// The studies that a source has to look for (related(), a Promise): however late they come, and again when it failed, which
// the panes for a prior say.
async function lookForRelated({ live, entry, take }) {
  const source = studySource;
  for (let wait = RELATED_RETRY_MS; live(); wait = Math.min(wait * 2, 60000)) {
    try {
      const found = await source.related(entry.studyInstanceUID);
      if (!live()) return;
      clearStatusTextOf(lookForRelated);
      const own = { ...DV.studySummary(entry), accessionNumber: entry.metadata.AccessionNumber || "" };
      const key = (s) => `${s.studyDate || ""}${s.studyTime || ""}`;
      take([own, ...found].sort((a, b) => key(b).localeCompare(key(a))));
      return;
    } catch (error) {
      if (!live()) return;
      console.warn("[viewer] the related studies could not be looked up, trying again", error && error.message ? error.message : error);
      hangingController.relatedFailed();
      setStatusText(DV.HangingController.LOOKUP_FAILED, lookForRelated);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

// The open patient's studies the source holds (source.studies(), newest first: the WasmSource's), shaped as the series
// panel and the hanging protocols take them (this study included); [] for a source without studies().
function sourceRelatedStudies(source) {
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

// A reading station host (window.DVReadingStation: not part of this viewer): SurfaceManager.decide for this
// window, or null (no station, not the primary window, or it took longer than 2 s).
function viewerStationDecision() {
  const station = window.DVReadingStation;
  if (typeof DV.SurfaceManager === "undefined" || !station || window.name !== station.PRIMARY_WINDOW) return Promise.resolve(null);
  return Promise.race([
    DV.SurfaceManager.decide(station, window).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
  ]);
}

// Panes on the reading station's secondary screens (src/viewer/surface-manager.js): only with a station host.
function startSurfaces(entry, related, decision) {
  if (typeof DV.SurfaceManager === "undefined" || !window.DVReadingStation) return;
  const hanging = hangingController;
  try {
    const manager = surfaceManager = new DV.SurfaceManager({
      grid: viewportGrid,
      studyStore,
      source: studySource,
      // The station resolved only after the open: the protocol is fitted to its sections now.
      onResolved: (resolved) => hanging.stationResolved(resolved),
      // A secondary window the user closed closes the set.
      onStationClose: () => {
        manager.closeAll();
        window.close();
      },
      reporting: false,
      onReportWindow: null,
    });
    manager.start({ entry, related, decision, hanging: hanging.surfaceInput }).catch((error) => {
      console.warn("[viewer] secondary screens failed", error && error.message ? error.message : error);
    });
  } catch (error) {
    console.warn("[viewer] secondary screens failed", error && error.message ? error.message : error);
  }
}

// Wires what is there from the start, before a study is open (DcmnormViewer.start, src/start.js). Returns what takes it
// back, for the session's end: the page goes on, so no listener of the viewer stays on its document or window.
function wirePage() {
  document.addEventListener("dv:study-metadata-changed", onStudyMetadataChanged);
  document.addEventListener("sb:study-unreadable", onStudyUnreadable);
  $(window).on("beforeunload.dvViewer", function () {
    if (studySource) studySource.teardownForUnload();
  });

  $("#cache-progress-trigger").on("click", function (event) {
    event.preventDefault();
    event.stopPropagation();
    cacheProgressPinnedOpen = !cacheProgressPinnedOpen;
    $("#cache-progress-shell").toggleClass("open", cacheProgressPinnedOpen);
  });

  $(document).on("click.dvViewer", function () {
    if (!cacheProgressPinnedOpen) return;
    cacheProgressPinnedOpen = false;
    $("#cache-progress-shell").removeClass("open");
  });

  $("#cache-progress-shell").on("click", function (event) {
    event.stopPropagation();
  });

  showLocalSourceStatus();
  return function unwirePage() {
    document.removeEventListener("dv:study-metadata-changed", onStudyMetadataChanged);
    document.removeEventListener("sb:study-unreadable", onStudyUnreadable);
    $(window).off(".dvViewer");
    $(document).off(".dvViewer");
    cacheProgressPinnedOpen = false;
    statusTextOwner = null;
    unreadableByStudy.clear();
  };
}

// What needs the open study and the client config: key images, findings and the measurement save hook.
function initStudyTools({ say }) {
  // Key images: star on the pane HUD, K, thumbnail right-click, filmstrip; only with study.key_images.
  try {
    if (DV.KeyImages && clientConfig) DV.KeyImages.init({ config: clientConfig, studyUid: getStudyUid(), grid: viewportGrid, studyStore });
  } catch (error) {
    console.error("Error initializing key images:", error);
  }
  // The sidebar's Findings tab: key images (above) and every measurement of the study.
  try {
    if (window.DVFindingsPanel) DVFindingsPanel.init({ config: clientConfig, studyUid: getStudyUid(), grid: viewportGrid, studyStore });
  } catch (error) {
    console.error("Error initializing the findings panel:", error);
  }
  // Measurements as working copies: every change goes to the save hook (src/viewer/hooks.js).
  try {
    if (window.DVMeasurementSave && clientConfig) DVMeasurementSave.init({ studyUid: getStudyUid(), grid: viewportGrid, studyStore });
  } catch (error) {
    console.error("Error initializing the measurement save hook:", error);
  }
  // Saving to the study (src/viewer/study-save.js): measurements as GSPS through the session's sink, drafts meanwhile.
  // After the parts above; only with a sink (DcmnormViewer.sink(): none hides every save action).
  try {
    const sink = DV.DcmnormViewer && typeof DV.DcmnormViewer.sink === "function" ? DV.DcmnormViewer.sink() : null;
    if (window.DVStudySave && sink) {
      DVStudySave.init({
        studyUid: getStudyUid(),
        studyStore,
        grid: viewportGrid,
        source: studySource,
        sink,
        identity: window.DVIdentity ? DVIdentity.forSession() : null,
        setStatus: say,
      });
    }
  } catch (error) {
    console.error("Error initializing saving:", error);
  }
  // The sidebar's Report tab (src/viewer/report-tab.js): after saving; only when the sink can store an SR and the host
  // has no reporting plugin.
  try {
    if (window.DVReportTab) DVReportTab.init({ studyUid: getStudyUid(), studyStore });
  } catch (error) {
    console.error("Error initializing the report tab:", error);
  }
}

// A source without a connection: the status label says where the images come from. A host's storage needs none: what
// hasn't arrived is said where it is missing (study-arrival.js).
function showLocalSourceStatus(storage) {
  $("#ws-status").removeClass("label-success label-danger label-warning").addClass("label-default").text(storage ? "" : "Local files")
    .attr("title", storage ? "" : "Images are read from files on this computer. Nothing is uploaded.").prop("hidden", !!storage);
}

// Builds the viewer over `source` (a StudySource: the WasmSource, or a host's) and opens `studyUid` (else the study
// openStudyUid names). Returns teardown(), whose `laidOut` is a promise: series and panes are on screen. It closes the source (its decode pool) and removes the listeners this added.
// Everything it made goes: the panes and their GPU textures, the caches, the parts' listeners and timers.
// events: the session's SessionEvents, with askedAt: performance.now() when "study-opening" was told.
function startViewer(source, studyUid, { events = null, askedAt = 0 } = {}) {
  if (studyUid) openStudyUid = studyUid;
  const laidOut = {};
  laidOut.promise = new Promise((resolve, reject) => Object.assign(laidOut, { resolve, reject }));
  laidOut.promise.catch(() => {}); // of no interest to a caller that doesn't wait for it
  const mine = {
    laidOut,
    live: () => session === mine,
    say: (text, owner) => { if (mine.live()) setStatusText(text, owner); },
  };
  session = mine;
  const ofSession = DV.sessionSource(source);
  studySource = ofSession.source;
  showLocalSourceStatus(studySource.kind === "storage");
  // A host-set clientConfig stays as it is; the default gets what the sink can store.
  const configOfHost = clientConfig !== VIEWER_CLIENT_CONFIG;
  if (!configOfHost) {
    clientConfig = viewerClientConfig(DV.DcmnormViewer ? DV.DcmnormViewer.sink() : null);
  }
  studySource.on("status", (value) => setWsStatus(value));
  studySource.on("ping", () => updateWsStatusTooltip("connected"));
  studySource.on("ready", () => {
    if (studyStore) studyStore.runQueue().catch((error) => {
      console.warn("[viewer] prefetch queue resume failed", error && error.message ? error.message : error);
    });
    if (studyStore) studyStore.runLosslessQueue().catch((error) => {
      console.warn("[viewer] lossless prefetch queue resume failed", error && error.message ? error.message : error);
    });
  });
  studyStore = new DV.StudyStore(studySource);
  seriesPanel = new DV.SeriesPanel(studyStore, "#studies-accordion");
  // The toolbar row: what does not fit goes into More tools.
  DV.toolbarOverflow = new DV.ToolbarOverflow({ root: DV.byId("patient-info-bar"), win: window });

  viewportGrid = new DV.ViewportGrid({
    container: "#viewport-grid",
    template: DV.byId("viewport-pane-template"),
    studyStore,
    source: studySource,
    seriesPanel,
  });
  if (events) loadEvents = new DV.LoadEvents({ events, source: studySource, grid: viewportGrid, studyUid: getStudyUid(), askedAt });
  // Built-in protocols + the user's own: the host's protocolStore plugin, else localStorage.
  const plugins = DV.DcmnormViewer ? DV.DcmnormViewer.plugins() : {};
  const hangingStore = plugins.protocolStore || DVHangingProtocols.createStore();
  hangingController = new DV.HangingController({
    grid: viewportGrid,
    studyStore,
    store: hangingStore,
    setStatus: mine.say,
    getSurfaceManager: () => (mine.live() ? surfaceManager : null),
    $menu: $("#protocol-select-menu"),
    arriving: (uid) => {
      const state = typeof source.studyState === "function" ? source.studyState(uid) : null;
      return !!state && !state.done;
    },
    onSave: () => DVHangingDialogs.openSave({
      store: hangingStore,
      controller: hangingController,
      canOrg: DV.hasPerm("viewer.protocols_org", clientConfig),
      setStatus: mine.say,
    }),
    onManage: () => DVHangingDialogs.openManage({ store: hangingStore }),
  });
  initStudyTools(mine);
  DVDocumentsWindow.init({ grid: viewportGrid, studyStore, source: studySource, setStatus: mine.say });

  let pageLeaving = false;
  // Both: the beforeunload handler above tears the source down, before pagehide fires.
  const onLeaving = () => { pageLeaving = true; };
  window.addEventListener("beforeunload", onLeaving, { capture: true });
  window.addEventListener("pagehide", onLeaving);
  (async function initializeViewer() {
    try {
      const cacheOpts = getCacheOptions();
      console.time("[viewer] total init");
      if (cacheOpts.disableCache) {
        DV.opfsCache.disableCache();
        DV.opfsVolumeCache.disableCache();
        DV.opfsThumbnailCache.disableCache();
      }
      // The caches and the source's connection don't depend on each other - run them together. A few tries
      // before the open fails: one dropped handshake is not a failed load.
      await Promise.all([
        DV.opfsCache.init(cacheOpts.purgeCache),
        DV.opfsVolumeCache.init(cacheOpts.purgeCache),
        DV.opfsThumbnailCache.init(cacheOpts.purgeCache),
        studySource.connect({ attempts: 3 }),
      ]);
      if (!mine.live()) return;
      await loadCurrentStudyAndRelated(mine);
      console.timeEnd("[viewer] total init");
    } catch (error) {
      // The window closing or navigating mid-load: leaving, not a failed load.
      if (pageLeaving || !mine.live()) return;
      console.error("Initialization error:", error);
      mine.say(error.message || "Failed to initialize viewer");
      laidOut.reject(error);
    }
  })();

  let tornDown = false;
  return Object.assign(teardown, { laidOut: laidOut.promise });
  function teardown() {
    if (tornDown) return;
    tornDown = true;
    // A load still running is leaving, not failing.
    pageLeaving = true;
    session = null;
    ofSession.release();
    window.removeEventListener("beforeunload", onLeaving, { capture: true });
    window.removeEventListener("pagehide", onLeaving);
    const closing = [
      () => window.DVMovieSave && DVMovieSave.close(),
      () => window.DVReportTab && DVReportTab.close(),
      () => window.DVDocumentsWindow && DVDocumentsWindow.destroy(),
      () => window.DVStudySave && DVStudySave.close(),
      () => window.DVFindingsPanel && DVFindingsPanel.close(),
      () => DV.KeyImages && DV.KeyImages.close(),
      () => window.DVMeasurementSave && DVMeasurementSave.close(),
      () => DV.ViewportContextMenu && DV.ViewportContextMenu.close(),
      () => studyArrival && studyArrival.close(),
      () => loadEvents && loadEvents.close(),
      () => surfaceManager && surfaceManager.close(),
      () => hangingController && hangingController.close(),
      () => DV.toolbarOverflow && DV.toolbarOverflow.destroy(),
      () => source && typeof source.close === "function" && source.close(),
      () => viewportGrid && viewportGrid.destroy(),
      () => studyStore && studyStore.close(),
      () => DV.closeHistogram(),
      () => DV.closeMetadataDialog(),
      () => DV.GpuSharedContext.release(document),
      ...[DV.opfsCache, DV.opfsVolumeCache, DV.opfsThumbnailCache].map((cache) => () => cache.clear()),
    ];
    for (const close of closing) {
      try {
        close();
      } catch (error) {
        console.warn("[viewer] a part did not close cleanly", error && error.message ? error.message : error);
      }
    }
    if (!configOfHost) clientConfig = VIEWER_CLIENT_CONFIG;
    openStudyUid = "";
    studySource = studyStore = seriesPanel = viewportGrid = surfaceManager = hangingController = studyArrival = loadEvents = null;
    DV.toolbarOverflow = null;
  }
}

if (DV.studyViews) {
  DV.studyViews.register({
    name: "the patient line",
    shows: ["#patient-info-meta"],
    reread: ({ entry, metadata }) => metadata && entry.studyInstanceUID === getStudyUid() && renderStudyMeta(entry.metadata),
  });
  DV.studyViews.register({
    name: "the key images",
    shows: ["#key-images-strip"],
    replaced: ({ sops }) => DV.KeyImages && DV.KeyImages.contentReplaced(sops),
  });
  // The values that were sampled from the pixels: made anew when the image is shown. Where the reader drew stays.
  const redrawMeasurements = (grid) => {
    if (window.DVFindingsPanel) DVFindingsPanel.refresh();
    if (window.DVReportTab) DVReportTab.redraw();
    if (grid.activeController && !grid.activeController.destroyed) grid.activeController._renderMeasurements(); // #measure-list
  };
  DV.studyViews.register({
    name: "the measurements' values",
    shows: ["#findings-measurements", "#dv-report-measurements", "#measure-list"],
    reread: ({ grid, metadata }) => metadata && redrawMeasurements(grid), // the series they are of
    replaced: ({ grid, studyStore, studyUid, sops }) => {
      const store = studyStore.getMeasurementStore();
      const entry = studyStore.getEntry(studyUid);
      const series = new Set(((entry && entry.seriesList) || []).filter((s) => (s.instances || []).some((i) => sops.has(i.sopInstanceUID))).map((s) => s.seriesInstanceUID));
      for (const record of store ? store.list({ studyUid }) : []) {
        if (record.space === "patient" ? series.has(record.seriesUid) : sops.has(record.sopUid)) store.update(record.id, { stats: null, statsSig: null, statsState: null }, { silent: true });
      }
      redrawMeasurements(grid);
    },
  });
  DV.studyViews.register({
    name: "the progress of loading",
    shows: ["#cache-progress-table"],
    reread: ({ studyStore }) => studyStore.renderCacheProgressUi(),
  });
  DV.studyViews.register({
    name: "the report window",
    shows: ["window of surface-manager.js"],
    reread: ({ entry, metadata }) => metadata && surfaceManager && surfaceManager.patientChanged(entry),
  });
  // Registered here: the dialog's own file knows nothing of studies that change. What it shows and would save is not the
  // image any more.
  DV.studyViews.register({
    name: "Save Movie",
    shows: ["#movie-save-modal"],
    replaced: ({ grid, sops }) => {
      const dialog = DV.byId("movie-save-modal");
      const pane = grid.activeController;
      if (!dialog || !pane || !pane.selectedSeries) return;
      const shown = pane.mprController.active ? pane.selectedSeries.instances || [] : [pane.getSelectedImageInstance()];
      if (!shown.some((image) => image && sops.has(image.sopInstanceUID))) return;
      dialog.querySelector(".movie-save-preview").hidden = true;
      DVMovieSave.close();
      $(dialog).modal("hide");
      setStatusText("Save Movie was closed: the image it would save was replaced or withdrawn");
    },
  });
}

if (typeof module !== "undefined" && module.exports) module.exports = { VIEWER_CLIENT_CONFIG, viewerClientConfig };

// What other files use.
Object.assign(DV, { setStatusText, clearStatusTextOf, getStudyUid, getViewportSize, wirePage, startViewer });
for (const [name, get] of Object.entries({
  studySource: () => studySource,
  studyStore: () => studyStore,
  viewportGrid: () => viewportGrid,
  studyArrival: () => studyArrival,
})) Object.defineProperty(DV, name, { get, enumerable: true, configurable: true });
Object.defineProperty(DV, "clientConfig", {
  get: () => clientConfig,
  set: (config) => { clientConfig = config; },
  enumerable: true,
  configurable: true,
});
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
