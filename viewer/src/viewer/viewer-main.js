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
// Without DVI18n or require (a bare script context): English.
const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : typeof require === "function" ? require("./i18n.js") : (() => {
  const fill = (text, p) => text.replace(/\{(\w+)\}/g, (all, k) => (p && Object.hasOwn(p, k) ? String(p[k]) : all));
  return { t: fill, tn: (one, other, n, p) => fill(n === 1 ? one : other, { ...p, n }) };
})();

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
let sidebarWidth = null;
let viewportGrid = null;
// The viewer's windows on other screens, with a host's station - see src/viewer/surface-manager.js.
let surfaceManager = null;
DV.surfaceWindows = () => (surfaceManager ? surfaceManager.openWindows() : []); // for a cover as a study is left
// What goes in which pane - see src/viewer/hanging-controller.js.
let hangingController = null;
// What a study that is still coming in changes and says - see src/viewer/study-arrival.js. Only with a source that tells.
let studyArrival = null;
// What is on the screens, for the host - see src/viewer/layout-state.js.
let layoutState = null;
// What the host is told of how far the study has come - see src/viewer/load-events.js.
let loadEvents = null;
// The open's panes come on the screen together (load-events.js RevealGate).
let revealGate = null;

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
// A study's metadata was read again (StudyStore.reloadStudyMetadata): an object was saved to it, or its header was
// corrected. Its patient first, in every window, then that study's thumbnails.
function onStudyMetadataChanged(event) {
  if (!event.detail) return;
  const uid = event.detail.studyInstanceUID;
  const entry = studyStore && studyStore.getEntry(uid);
  if (entry && entry.metadata && uid === openStudyUid) renderStudyMeta(entry.metadata);
  const steps = [
    () => viewportGrid && viewportGrid.reindexStudySeries(uid, event.detail.seriesRemap),
    () => viewportGrid && viewportGrid.refreshStudyText(),
    () => hangingController && hangingController.remapStudySeries(uid, event.detail.seriesRemap),
    () => hangingController && hangingController.metadataChanged(uid),
    () => surfaceManager && surfaceManager.metadataChanged(),
    () => seriesPanel && seriesPanel.refreshStudy(uid),
  ];
  DV.eachOne(steps, "a study's metadata changed", (step) => step());
}

// A StudyArrival for the open session, or null.
function watchArrival({ live }) {
  if (typeof studySource.studyState !== "function") return null;
  const hanging = hangingController;
  return new DV.StudyArrival({
    source: studySource, studyStore, grid: viewportGrid, seriesPanel, hanging, studyUid: getStudyUid(),
    onFirstSeries: (entry) => {
      hanging.open({ entry, protocols: hanging.store.load() }).then(({ initial }) => {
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
  node.text(tn("{n} image unreadable", "{n} images unreadable", total));
  node.attr(
    "title",
    studies === 1
      ? tn("{n} instance in this study could not be read and is not shown. Everything else opened normally.", "{n} instances in this study could not be read and are not shown. Everything else opened normally.", total)
      : tn("{n} instance in {studies} open studies could not be read and is not shown. Everything else opened normally.", "{n} instances in {studies} open studies could not be read and are not shown. Everything else opened normally.", total, { studies }),
  );
  node.prop("hidden", total === 0);
}

// A remote source's connection ("status" events; the sources over files and a host's storage have none): nothing is
// said of one that works, is being made or rests until the next request. Only that it's gone.
function sayConnection(value) {
  const isGone = !["connected", "connecting", "idle"].includes(value);
  $("#ws-status").removeClass("label-default").addClass("label-warning").text(isGone ? t("No connection to the images") : "")
    .attr("title", isGone ? t("Images that are not here yet can't be fetched until the connection is back.") : "").prop("hidden", !isGone);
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
// Which ones, and their order, are the host's (config.patientBar, src/config/). The label is the viewer's language's.
const PATIENT_ROWS = {
  name: (m) => ["name", t("Patient"), m.PatientName],
  id: (m) => ["id", t("ID"), m.PatientID],
  sex: (m) => ["sex", t("Sex"), m.PatientSex],
  birthDate: (m) => ["dob", t("DOB"), formatDate(m.PatientBirthDate)],
  accession: (m) => ["accession", t("Accession"), m.AccessionNumber],
};

// The text of a patient field, "" for none: null, undefined, blanks, or the words a missing value becomes when it is
// turned into text ("undefined", "null").
function shownValue(value) {
  if (value == null) return "";
  const text = String(value).trim();
  return text === "undefined" || text === "null" ? "" : text;
}

function renderStudyMeta(metadata) {
  const fields = DV.viewerConfig ? DV.viewerConfig.patientFields() : Object.keys(PATIENT_ROWS);
  // A field the study has no value for is left out: also one that a host's summary wrote from a missing value.
  const rows = fields.map((field) => PATIENT_ROWS[field](metadata)).map(([key, label, value]) => [key, label, shownValue(value)]).filter(([, , value]) => value);

  // The name's title is everything: the name may truncate and the other fields leave the row when space is short
  // (ToolbarOverflow); the name and the ID always show.
  const all = rows.map(([, label, value]) => `${label}: ${value}`).join("\n");
  // dir: what is cut is the end of a value as it is written, and it changes nothing of the order beside it.
  const html = rows.map(([key, label, value]) => {
    const safeValue = DV.escapeHtml(value);
    const title = key === "name" ? DV.escapeHtml(all) : safeValue;
    return `<div class='meta-item' data-meta='${key}'><span class='meta-label'>${DV.escapeHtml(label)}:</span><span class='meta-value' dir='auto' title='${title}'>${safeValue}</span></div>`;
  }).join("");
  $("#patient-info-meta").html(html);
  const phone = DV.PhoneLayout && DV.PhoneLayout.current();
  if (phone) phone.detailsChanged();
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
// windowsReady: the other windows are there and show nothing of an earlier study (SurfaceManager.prepare). Until then
// nothing of this one is drawn, in any window.
async function loadCurrentStudyAndRelated({ live, say, laidOut, savedStates }, windowsReady) {
  const studyUid = getStudyUid();
  if (!studyUid) {
    say(t("Ready"));
    return;
  }

  // pageNavigationStart is 0: performance.now() is already relative to this page's navigation start, so the study's Init
  // timing covers the whole page load.
  const pageNavigationStart = 0;
  // Built-in protocols plus the user's own (src/viewer/hanging-protocol-client.js, localStorage); never rejects.
  const protocolsPromise = hangingController.store.load();
  console.time("[viewer] metadata fetch");
  // `coldstart` (benchmark runs): measure this open cold.
  const entry = await studyStore.getOrLoadStudy(studyUid, pageNavigationStart, { coldStart: "coldstart" in DV.getUrlParameters() });
  console.timeEnd("[viewer] metadata fetch");
  await windowsReady;
  if (!live()) return;

  surfaceManager.setStudy(entry);
  renderStudyMeta(entry.metadata);
  viewportGrid.setCurrentStudy(entry.studyInstanceUID);
  studyStore.initializeStudyPrefetchQueue(entry);

  studyArrival = watchArrival({ live });
  if (studyArrival) studyArrival.onReloaded = () => { if (live()) layoutState.seriesCame(); };
  // The hanging protocol's layout and panes, fitted to the screens there are.
  console.log("[viewer] hanging the study");
  const { initial: initialMainPromise } = await hangingController.open({
    entry,
    protocols: protocolsPromise,
    // A source that needn't look for them: a protocol for two of the patient's studies is hung at once.
    related: typeof studySource.related === "function" ? null : sourceRelatedStudies(studySource),
  });
  if (!live()) return;
  surfaceManager.start(hangingController.surfaceInput);
  layoutState.open();
  savedStates.load();
  if (studyArrival) studyArrival.refresh();
  laidOut.resolve();
  if (loadEvents) loadEvents.laidOut(entry.metadata.series.reduce((n, series) => n + series.instances.length, 0));
  if (revealGate) revealGate.laidOut();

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
    modalities: DV.studySummary(entry).modalities,
    accessionNumber: entry.metadata.AccessionNumber || "",
  }];

  // Click target for any thumbnail in the accordion (current study or a related one) - loads
  // it into whichever pane is currently active/selected, per the multi-viewport click-target
  // rule (drag-and-drop, wired in ViewportGrid, targets any pane regardless of selection).
  seriesPanel.onThumbnailClick = ({ studyUid: clickedStudyUid, seriesIndex, viewRequestedAt }) => {
    viewportGrid.activateSeriesInPane(viewportGrid.activeIndex, clickedStudyUid, seriesIndex, viewRequestedAt).catch((error) => {
      console.error(error);
      say(error.message || t("Failed to load series"));
    });
  };

  // The current study's own thumbnails right away; the panel is rendered again with the priors below.
  seriesPanel.render(studyUid, relatedStudies);

  const take = (related) => {
    if (related.length > 0) {
      relatedStudies = related;
      if (typeof studySource.related === "function") seriesPanel.addStudies(relatedStudies);
      else seriesPanel.render(studyUid, relatedStudies);
    }
    // The panes reserved for a prior. Not awaited: a cold prior can take a while, and nothing below needs it.
    hangingController.relatedSettled(relatedStudies);
    if (revealGate) revealGate.relatedKnown = true;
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
      take(seriesPanel.inOrder([own, ...found]));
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

// Wires what is there from the start, before a study is open (DcmnormViewer.start, src/start.js). Returns what takes it
// back, for the session's end: the page goes on, so no listener of the viewer stays on its document or window.
// isLocal: files of this computer will be opened, and nothing of a host is there that they, or work on them, can go to.
function wirePage({ isLocal = false } = {}) {
  document.addEventListener("dv:study-metadata-changed", onStudyMetadataChanged);
  document.addEventListener("dv:study-unreadable", onStudyUnreadable);
  $(window).on("beforeunload.dvViewer", function () {
    if (studySource) studySource.teardownForUnload();
  });

  sayLocalFiles(isLocal);
  return function unwirePage() {
    document.removeEventListener("dv:study-metadata-changed", onStudyMetadataChanged);
    document.removeEventListener("dv:study-unreadable", onStudyUnreadable);
    $(window).off(".dvViewer");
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
  // The Segments tab, there once the study has a segmentation.
  try {
    if (DV.segmentationPanel) DV.segmentationPanel.init({ store: DV.segmentations, studyUid: getStudyUid(), studyStore, grid: viewportGrid });
  } catch (error) {
    console.error("Error initializing the segments panel:", error);
  }
  try {
    if (DV.parametricMapPanel) DV.parametricMapPanel.init({ store: DV.parametricMaps, studyUid: getStudyUid(), studyStore, grid: viewportGrid });
  } catch (error) {
    console.error("Error initializing the panel of the parametric maps:", error);
  }
  // Measurements as working copies: every change goes to the save hook (src/viewer/hooks.js).
  try {
    if (window.DVMeasurementSave && clientConfig) DVMeasurementSave.init({ studyUid: getStudyUid(), grid: viewportGrid, studyStore, source: studySource });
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
        studies: listedStudies(seriesPanel),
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
  if (DV.viewerConfig) DV.viewerConfig.paint();
}

// What the series panel lists, for the study a saved image goes to: with why a study may not be shown.
function listedStudies(panel) {
  return () => panel.studies.map((summary) => {
    const entry = studyStore && studyStore.getEntry(summary.studyInstanceUID);
    return { ...summary, refusal: entry && entry.metadata ? panel.refusalOf(entry) : "" };
  });
}

// The host changed its config (session.configure), or its preferences came: what is on screen is drawn by it again.
function followConfig(mine, changed) {
  if (!mine.live()) return;
  initStudyTools(mine); // a feature that wasn't allowed until now
  if (window.DVFindingsPanel) DVFindingsPanel.configChanged();
  if (sidebarWidth) sidebarWidth.follow();
  if (DV.KeyImages) DV.KeyImages.refresh();
  if (DV.segmentations) DV.segmentations.settingsChanged();
  if (DV.overlayPlanes) DV.overlayPlanes.settingsChanged();
  if (DV.segmentationEditor) DV.segmentationEditor.settingsChanged();
  // What is open and no longer offered ends. A menu shows what there was.
  if (changed) {
    if (DV.ViewportContextMenu) DV.ViewportContextMenu.close();
    $(".kis-menu").remove();
    if (DV.studyObjects) DV.studyObjects.changed(); // the icons of a tool that is hidden or back
  }
  if (window.DVStudySave) DVStudySave.refresh();
  const movie = $("#movie-save-modal").data("bs.modal"); // not shown: it is closing, with the movie saved or given up
  if (movie && movie.isShown && !DV.viewerConfig.allowed("exportMovie")) {
    movie.hide(); // its own end: a movie being made goes with it
    setStatusText(t("Not saved: saving movies was switched off"));
  }
  DVHangingDialogs.configChanged();
  if (DV.useRecording) DV.useRecording.configChanged();
  if (DV.reading) DV.reading.configChanged();
  DVDocumentsWindow.refresh();
  viewportGrid.paneLink.registration.configChanged();
  viewportGrid.paneLink.refreshOverlays();
  DV.eachPane(viewportGrid.controllers, "the host's config", (controller) => controller.configChanged());
  viewportGrid.refreshStudyText();
  const entry = studyStore.getEntry(getStudyUid());
  if (entry && entry.metadata) renderStudyMeta(entry.metadata);
}

// Every date on screen again, in the format there is now.
function followDateFormat(mine) {
  if (!mine.live()) return;
  const entry = studyStore.getEntry(getStudyUid());
  if (entry && entry.metadata) renderStudyMeta(entry.metadata);
  seriesPanel.refreshDates();
  viewportGrid.refreshStudyText();
  DVDocumentsWindow.refresh();
}

// Where the images come from, for files of this computer. What hasn't arrived from a host's storage is said where it is
// missing (study-arrival.js).
function sayLocalFiles(isLocal) {
  $("#ws-status").removeClass("label-warning").addClass("label-default").text(isLocal ? t("Local files") : "")
    .attr("title", isLocal ? t("Images are read from files on this computer. Nothing is uploaded.") : "").prop("hidden", !isLocal);
}

// Builds the viewer over `source` (a StudySource: the WasmSource, or a host's) and opens `studyUid` (else the study
// openStudyUid names). Returns teardown(), whose `laidOut` is a promise: series and panes are on screen. It closes the source (its decode pool) and removes the listeners this added.
// Everything it made goes: the panes and their GPU textures, the caches, the parts' listeners and timers.
// station: the host's HostStation (docs/viewer-host-contract.md section 7), if it has one. events: the session's
// SessionEvents, with askedAt: performance.now() when "study-opening" was told. teardown.layout is session.layout's
// LayoutState, teardown.surfaces session.windows' SurfaceManager. teardown({ next: true }): another study follows,
// which has the page's WebGL context, with nothing of this one in it. left: what the teardown of the study before returned,
// when this is the next one of the same session. isLocal: as of wirePage.
function startViewer(source, studyUid, { station = null, events = null, askedAt = 0, left = null, isLocal = false, persistence = "browser", linkedWindows = false } = {}) {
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
  sayLocalFiles(isLocal);
  // A host-set clientConfig stays as it is; the default gets what the sink can store.
  const configOfHost = clientConfig !== VIEWER_CLIENT_CONFIG;
  if (!configOfHost) {
    clientConfig = viewerClientConfig(DV.DcmnormViewer ? DV.DcmnormViewer.sink() : null);
  }
  studySource.on("status", sayConnection);
  studySource.on("ready", () => {
    if (studyStore) studyStore.runQueue().catch((error) => {
      console.warn("[viewer] prefetch queue resume failed", error && error.message ? error.message : error);
    });
    if (studyStore) studyStore.runLosslessQueue().catch((error) => {
      console.warn("[viewer] lossless prefetch queue resume failed", error && error.message ? error.message : error);
    });
  });
  studyStore = new DV.StudyStore(studySource);
  DV.diagnostics = new DV.Diagnostics({ studyStore, source: studySource });
  seriesPanel = new DV.SeriesPanel(studyStore, "#studies-accordion");
  const [shell, edge] = [".viewer-shell", ".sidebar-edge"].map((selector) => $(selector)[0]);
  sidebarWidth = shell && edge ? new DV.SidebarWidth({
    shell, handle: edge, toggle: $(".sidebar-fold")[0], storage: () => (DV.viewerConfig ? DV.viewerConfig.storage() : window.localStorage), onSized: () => seriesPanel && seriesPanel.resized(),
  }) : null;
  DV.sidebar = sidebarWidth;
  // The toolbar row: what does not fit goes into More tools.
  DV.toolbarOverflow = new DV.ToolbarOverflow({ root: DV.byId("patient-info-bar"), win: window });

  viewportGrid = new DV.ViewportGrid({
    container: "#viewport-grid",
    template: DV.byId("viewport-pane-template"),
    studyStore,
    source: studySource,
    seriesPanel,
  });
  if (DV.SegmentationStore) {
    DV.segmentations = new DV.SegmentationStore({
      source: studySource, studyStore, grid: viewportGrid, setStatus: (text) => mine.say(text),
      storage: () => (DV.viewerConfig ? DV.viewerConfig.storage() : window.localStorage),
    });
    DV.parametricMaps = new DV.ParametricMapStore({ source: studySource, studyStore, grid: viewportGrid, setStatus: (text) => mine.say(text) });
    DV.overlayPlanes = new DV.OverlayPlanes({ source: studySource, storage: () => (DV.viewerConfig ? DV.viewerConfig.storage() : window.localStorage) });
    DV.overlayPlanes.on(() => DV.studyObjects.changed());
    const source = studySource;
    const ask = (action, payload) => source.wsRequest(action, payload);
    DV.segmentationEditor = new DV.SegmentationEditor({
      store: DV.segmentations, studyStore, grid: viewportGrid, setStatus: (text) => mine.say(text),
      storage: () => (DV.viewerConfig ? DV.viewerConfig.storage() : window.localStorage),
      ask, values: new DV.SegmentValues({ ask }),
    });
    DV.segmentTools.follow(DV.segmentationEditor, viewportGrid);
    for (const store of [DV.segmentations, DV.parametricMaps]) DV.studyObjects.follow(store);
    DV.studyObjects.on(() => seriesPanel.refreshObjects());
  }
  if (events) loadEvents = new DV.LoadEvents({ events, source: studySource, grid: viewportGrid, studyUid: getStudyUid(), askedAt, isFilling: () => !!surfaceManager && surfaceManager.isFilling });
  // For a source that can't say so an image is here.
  const isHere = ({ studyInstanceUID: uid, sopInstanceUID: sop }, frame) =>
    typeof source.arrived !== "function" || source.arrived(uid, sop, frame) || (typeof source.isStored === "function" && source.isStored(uid, sop));
  revealGate = new DV.RevealGate({
    grid: viewportGrid, isHere,
    isFilling: () => !!surfaceManager && (surfaceManager.isFilling || surfaceManager.isHanging),
    isPanelReady: () => !seriesPanel || seriesPanel.showsPictures(isHere),
  });
  // Built-in protocols + the user's own: the host's protocolStore plugin, else localStorage (with persistence "none" only
  // read: what the reader saves is kept for the page).
  const plugins = DV.DcmnormViewer ? DV.DcmnormViewer.plugins() : {};
  const ownStore = plugins.protocolStore ? null : DVHangingProtocols.createStore(persistence === "none" ? { keep: "page" } : {});
  // A change of them, made here or elsewhere, is told to the host.
  const protocolChanges = DVProtocolChanges.watch(plugins.protocolStore || ownStore, (change) => {
    if (events && mine.live()) events.emit("protocols-changed", change);
  });
  const hangingStore = protocolChanges.store;
  const canOrg = () => (hangingStore.hasOrg || DV.hasPerm("viewer.protocols_org", clientConfig))
    && (!DV.viewerConfig || DV.viewerConfig.allowed("editOrgProtocols"));
  // One patient's screens as they were (src/extensions/saved-state.js): made below, with the layout.
  let savedStates = null;
  const openState = async (id) => {
    const state = savedStates.list().find((one) => one.id === id);
    if (!state) return;
    const shown = await savedStates.open(state);
    if (!shown || !mine.live()) return;
    const parts = [t("Opened {name}.", { name: state.name })];
    if (shown.panes.length) parts.push(t("Not exactly as it was: pane {panes}.", { panes: shown.panes.join(", ") }));
    if (shown.screens) parts.push(tn("{n} of its screens isn't open.", "{n} of its screens aren't open.", shown.screens));
    mine.say(parts.join(" "));
  };
  // A series turned out to hold two values in all, or more: its window, and what its panes say of it.
  if (typeof source.on === "function") {
    source.on("seriesvalues", ({ studyUid, seriesUid }) => {
      if (!mine.live() || !viewportGrid) return;
      DV.eachPane(viewportGrid.controllers, "the two values of a series", (pane) => {
        if (pane.studyEntry && pane.studyEntry.studyInstanceUID === studyUid && pane.selectedSeries && pane.selectedSeries.seriesInstanceUID === seriesUid) pane.seriesValuesChanged();
      });
    });
  }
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
    // Every series of the study is listed, and of each the viewer has what its header says: the series that the source
    // knows by a header are all in the study's metadata here (which a reload brings later).
    seriesKnown: (uid) => {
      const known = typeof source.seriesHeaded === "function" ? source.seriesHeaded(uid) : null;
      if (!known) return true;
      if (known.listing !== "complete" || known.waiting.size) return false;
      const entry = studyStore.getEntry(uid);
      const here = new Set(((entry && entry.metadata && entry.metadata.series) || []).map((series) => series.SeriesInstanceUID));
      return [...known.headed].every((series) => here.has(series));
    },
    seriesCounts: (uid) => (typeof source.seriesExpected === "function" ? source.seriesExpected(uid) : null),
    onSave: () => DVHangingDialogs.openSave({
      store: hangingStore,
      controller: hangingController,
      canOrg,
      setStatus: mine.say,
    }),
    onManage: (id) => DVHangingDialogs.openManage({ store: hangingStore, canOrg, id, states: savedStates }),
    states: {
      list: () => (savedStates ? savedStates.list() : []),
      open: (id) => {
        openState(id).catch((error) => console.warn("[viewer] the saved state could not be opened:", error && error.message ? error.message : error));
      },
      onSave: () => DVHangingDialogs.openSaveState({ states: savedStates, setStatus: mine.say }),
    },
  });
  surfaceManager = new DV.SurfaceManager({
    grid: viewportGrid,
    studyStore,
    source: studySource,
    station: station ? new DVHostStation.HostStation(station) : null,
    left,
    onSections: (sections) => { if (mine.live()) hangingController.stationResolved(sections); },
    onChanged: () => {
      if (!mine.live()) return;
      layoutState.changed();
      if (loadEvents) loadEvents.lookSoon();
      if (revealGate) revealGate.check();
    },
    onWindowClosed: () => { if (mine.live()) hangingController.keepCurrent(); },
    onChecked: () => { if (mine.live()) seriesPanel.recheck(); },
    linked: linkedWindows,
    onSetClosed: (detail) => { if (events) events.emit("windows-closed", detail); },
  });
  seriesPanel.refusalOf = (entry) => (viewportGrid && viewportGrid.studyGuard ? viewportGrid.studyGuard(entry) : "");
  layoutState = new DV.LayoutState({
    grid: viewportGrid,
    hanging: hangingController,
    surfaces: surfaceManager,
    studyStore,
    onChange: (state) => { if (events) events.emit("layout-changed", state); },
  });
  savedStates = DV.createSavedStates({
    grid: viewportGrid,
    layoutState,
    hanging: hangingController,
    store: plugins.stateStore || DVSavedStates.createStore(persistence === "none" ? { keep: "page" } : {}),
    live: mine.live,
    onChange: () => { if (mine.live()) hangingController.renderMenu(); },
  });
  mine.savedStates = savedStates;
  const reading = DV.reading = DV.createReading({
    grid: viewportGrid,
    layoutState,
    hanging: hangingController,
    savedStates,
    host: plugins.readingHost || null,
    keep: persistence === "none" ? "page" : undefined,
    live: mine.live,
    say: mine.say,
    onChange: (state) => { if (events && (mine.live() || !state)) events.emit("reading-changed", state); },
  });
  const useRecording = DV.useRecording = DV.createUseRecording({
    grid: viewportGrid,
    version: DV.viewerVersion || null,
    live: mine.live,
    say: mine.say,
    onChange: (state) => {
      if (events) events.emit("use-recording-changed", state);
      if (mine.live()) hangingController.renderMenu();
    },
  });
  hangingController.readings = () => [...reading.menu(), ...useRecording.menu()];
  hangingController.onReading = (action, id) => (action === "use-recording" ? useRecording.chosen() : reading.chosen(action, id));
  viewportGrid.onLayoutChosen = () => {
    if (!mine.live()) return;
    hangingController.layoutChosen();
    hangingController.keepCurrent();
  };
  viewportGrid.onLayoutChanged = () => {
    if (!mine.live()) return;
    layoutState.changed();
    reading.layoutChanged();
  };
  const windowsReady = surfaceManager.prepare().catch((error) => {
    console.warn("[screens] the other screens are not used:", error && error.message ? error.message : error);
  });
  // A pane's cine starts or stops: the session's "playback" (docs/viewer-host-contract.md section 8), kept, so that a listener
  // that comes later hears whether one plays now.
  if (events && DV.vcOnPlayback) DV.vcOnPlayback((detail) => events.emit("playback", detail, { keep: true }));
  const unfollow = [
    DV.viewerConfig && DV.viewerConfig.onChange((changed) => followConfig(mine, changed)),
    DVDateFormat.onChange(() => followDateFormat(mine)),
  ];
  initStudyTools(mine);
  const settingsMenu = DVSettingsFile.menu({ store: hangingStore, readings: () => DV.reading, setStatus: mine.say });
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
      await loadCurrentStudyAndRelated(mine, windowsReady);
      console.timeEnd("[viewer] total init");
    } catch (error) {
      // The window closing or navigating mid-load: leaving, not a failed load.
      if (pageLeaving || !mine.live()) return;
      console.error("Initialization error:", error);
      mine.say(error.message || t("Failed to initialize viewer"));
      if (revealGate) revealGate.reveal(); // what the panes say of it
      layoutState.fail(error);
      laidOut.reject(error);
    }
  })();

  let tornDown = false;
  return Object.assign(teardown, { laidOut: laidOut.promise, layout: layoutState, surfaces: surfaceManager });
  // -> { close() } of the windows on other screens, which are blank and stay for the next viewer. Never throws: what is
  // called here is the host's too (its source, its protocol store, its plugins).
  function teardown({ next = false } = {}) {
    if (tornDown) return null;
    tornDown = true;
    let windows = null;
    // A load still running is leaving, not failing.
    pageLeaving = true;
    session = null;
    const closing = [
      // First: every window is blank before anything else is done.
      () => { windows = surfaceManager.close(); },
      () => layoutState.close(),
      ...unfollow.filter(Boolean),
      () => ofSession.release(),
      () => window.removeEventListener("beforeunload", onLeaving, { capture: true }),
      () => window.removeEventListener("pagehide", onLeaving),
      () => window.DVMovieSave && DVMovieSave.close(),
      // Before the parts whose work it keeps: what changed in the last moment is read from them once more.
      () => window.DVStudySave && DVStudySave.close(),
      () => window.DVIdentity && DVIdentity.dismiss(),
      () => window.DVReportTab && DVReportTab.close(),
      () => window.DVDocumentsWindow && DVDocumentsWindow.destroy(),
      () => window.DVFindingsPanel && DVFindingsPanel.close(),
      () => sidebarWidth && sidebarWidth.close(),
      () => DV.segmentationPanel && DV.segmentationPanel.close(),
      () => DV.segmentationEditor && DV.segmentationEditor.close(),
      () => DV.segmentations && DV.segmentations.close(),
      () => DV.parametricMapPanel && DV.parametricMapPanel.close(),
      () => DV.parametricMaps && DV.parametricMaps.close(),
      () => DV.overlayPlanes && DV.overlayPlanes.close(),
      () => DV.plainSegmentations && DV.plainSegmentations.clear(),
      () => DV.studyObjects && DV.studyObjects.close(),
      () => DV.KeyImages && DV.KeyImages.close(),
      () => window.DVMeasurementSave && DVMeasurementSave.close(),
      () => DV.ViewportContextMenu && DV.ViewportContextMenu.close(),
      () => studyArrival && studyArrival.close(),
      () => loadEvents && loadEvents.close(),
      () => revealGate && revealGate.close(),
      () => DV.useRecording && DV.useRecording.close(),
      () => DV.reading && DV.reading.close(),
      () => hangingController && hangingController.close(),
      () => settingsMenu.close(),
      () => protocolChanges.close(),
      () => ownStore && ownStore.close(),
      () => DV.toolbarOverflow && DV.toolbarOverflow.destroy(),
      () => DV.diagnostics.close(),
      () => source && typeof source.close === "function" && source.close(),
      () => viewportGrid && viewportGrid.destroy(),
      // After the panes: a cine that played until now is told to have stopped.
      () => DV.vcOnPlayback && DV.vcOnPlayback(null),
      () => studyStore && studyStore.close(),
      () => DV.closeHistogram(),
      () => DV.closeMetadataDialog(),
      () => (next ? DV.GpuSharedContext.renew(document) : DV.GpuSharedContext.release(document)),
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
    DV.sidebar = studySource = studyStore = seriesPanel = sidebarWidth = viewportGrid = surfaceManager = hangingController = layoutState = studyArrival = null;
    loadEvents = revealGate = null;
    DV.toolbarOverflow = DV.diagnostics = DV.segmentations = DV.segmentationEditor = DV.parametricMaps = DV.overlayPlanes = DV.reading = DV.useRecording = null;
    return windows;
  }
}

if (DV.studyViews) {
  DV.studyViews.register({
    name: "the patient line",
    shows: ["#patient-info-meta", "#dv-phone-details"],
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
    for (const pane of grid.controllers) if (!pane.destroyed) pane._renderMeasurements(); // its labels, and #measure-list
  };
  DV.studyViews.register({
    name: "the measurements' values",
    shows: ["#findings-measurements", "#dv-report-measurements", "#measure-list"],
    reread: ({ grid, metadata }) => metadata && redrawMeasurements(grid), // the series they are of
    replaced: ({ grid, studyStore, studyUid, sops }) => {
      if (window.DVMeasurementSave) DVMeasurementSave.contentReplaced(sops);
      const store = studyStore.getMeasurementStore();
      const entry = studyStore.getEntry(studyUid);
      const series = new Set(((entry && entry.seriesList) || []).filter((s) => (s.instances || []).some((i) => sops.has(i.sopInstanceUID))).map((s) => s.seriesInstanceUID));
      for (const record of store ? store.list({ studyUid }) : []) {
        if (record.space === "patient" ? series.has(record.seriesUid) : sops.has(record.sopUid)) store.update(record.id, { stats: null, statsSig: null, statsState: null, outdated: true }, { silent: true });
      }
      redrawMeasurements(grid);
    },
  });
  DV.studyViews.register({
    name: "diagnostics",
    shows: ["#diagnostics-table"],
    reread: () => DV.diagnostics && DV.diagnostics.paint(),
  });
  DV.studyViews.register({
    name: "the windows on other screens",
    shows: [".surface-patient"], // in the window's own page; the toolbar's copy there follows the toolbar, panes are panes
    reread: ({ metadata }) => metadata && surfaceManager && surfaceManager.metadataChanged(),
  });
  // The text of a panel is the host's own.
  DV.studyViews.register({
    name: "what extensions say of a study",
    shows: [".dv-ext-corner", ".dv-ext-badges"],
    reread: () => DV.viewerExtensions && DV.viewerExtensions.studyReread(),
    replaced: ({ studyUid, sops }) => DV.viewerExtensions && DV.viewerExtensions.studyReplaced(studyUid, sops),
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
      if (!DV.shownInstances(pane).some(({ instance }) => sops.has(instance.sopInstanceUID))) return;
      dialog.querySelector(".movie-save-preview").hidden = true;
      DVMovieSave.close();
      $(dialog).modal("hide");
      setStatusText(t("Save Movie was closed: the image it would save was replaced or withdrawn"));
    },
  });
}

if (typeof module !== "undefined" && module.exports) module.exports = { VIEWER_CLIENT_CONFIG, viewerClientConfig };

// session.hanging (src/index.js): a protocol of the reader's or the organisation's shown in "Manage my
// protocols" -> whether there is one to show.
function editProtocol(id) {
  if (!hangingController) return false;
  const found = hangingController.store.list().some((p) => p.id === id && p.scope !== "builtin");
  if (found) hangingController.onManage(id);
  return found;
}

// ... and what is on screen saved as one: { name, scope, auto, match }, name required.
async function saveProtocol(given) {
  if (!hangingController) throw new Error("no study is open");
  const controller = hangingController;
  checkScope(given);
  const saved = await DVHangingDialogs.saveAs({ store: controller.store, controller, given });
  if (!controller.closed) controller.markSaved(saved);
  return saved;
}

function checkScope(given) {
  if (given.scope === "org" && !(DV.DcmnormViewer && DV.DcmnormViewer.plugins().protocolStore)) {
    throw new Error("Only the host's protocol store keeps the organisation's protocols, and there is none.");
  }
  if (given.scope === "org" && DV.viewerConfig && !DV.viewerConfig.allowed("editOrgProtocols")) {
    throw new Error("The organisation's protocols can't be made or changed here.");
  }
}

// A protocol as a DICOM Hanging Protocol file's bytes, and one of such a file kept: { protocol, notes }.
async function exportProtocol(id) {
  if (!hangingController) throw new Error("no study is open");
  const protocol = [...hangingController.store.list(), ...DV.BUILTIN_PROTOCOLS].find((held) => held && held.id === id);
  if (!protocol) throw new Error(`there is no protocol ${id}`);
  return (await DVHangingFiles.toFile(protocol)).bytes;
}
// The reader's and the organisation's protocols as they are known now, and read again where they are kept.
const listProtocols = () => (hangingController ? structuredClone(hangingController.store.list()) : []);
async function refreshProtocols() {
  if (!hangingController) throw new Error("no study is open");
  await hangingController.store.refresh();
  return listProtocols();
}
async function importProtocol(bytes, given) {
  if (!hangingController) throw new Error("no study is open");
  if (given.scope !== undefined && given.scope !== "personal" && given.scope !== "org") throw new Error(`importDicom: scope ${JSON.stringify(given.scope)} is neither "personal" nor "org"`);
  checkScope(given);
  const { store } = hangingController;
  return DVHangingFiles.keep(store, await DVHangingFiles.fromFile(new Uint8Array(bytes)), given.scope);
}

// session.settings: the reader's settings and protocols as a file has them (settings-file.js), and taken from one.
async function exportSettings() {
  if (!hangingController) throw new Error("no study is open");
  return DVSettingsFile.make(hangingController.store, DV.reading);
}
async function importSettings(file) {
  if (!hangingController) throw new Error("no study is open");
  return DVSettingsFile.take(file, hangingController.store, DV.reading);
}

// What other files use.
Object.assign(DV, { exportSettings, importSettings, setStatusText, clearStatusTextOf, getStudyUid, getViewportSize, wirePage, startViewer, editProtocol, saveProtocol, exportProtocol, importProtocol, listProtocols, refreshProtocols });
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
