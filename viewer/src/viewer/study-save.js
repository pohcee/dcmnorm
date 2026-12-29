/**
 * The save controller: what the user made in the open study (measurements; key images and the report register their own
 * parts) is written as DICOM objects through the session's sink (DcmnormViewer.sink(), spec section 5.3), next to the study,
 * and read back as the user's own editable work. Unsaved work is kept as a draft (sink.saveDraft) meanwhile. The page's Save
 * button (#dv-btn-save, its badge, its menu) is wired here when the page has it.
 *
 * Global `DVStudySave` (classic script, after measurement-save.js, key-images.js and findings-panel.js; module.exports in
 * node):
 *   init({studyUid, studyStore, grid, source, sink, identity?, studies?, setStatus?, deps?}) -> boolean   false without a sink
 *     studies() -> [{studyInstanceUID, studyDate, studyTime?, studyDescription, modalities, refusal?}]: the patient's studies as
 *     the series panel lists them, the open one too; refusal: why no pane may show that one, or "".
 *   ready() -> Promise       the draft restored and the first hydration started (tests wait for it)
 *   state() -> {dirty: {measurements: number, keyImages: boolean, report: boolean, segmentations?: number, parametricMaps?: number, objects?: number}, unsavable, saving,
 *               queued, queuedParts, failures, discardable, lastError: {kind, error} | null, downloadFallback, downloaded, status, statusSeq}
 *     queued: how many objects are on their way to the server (safe on this computer: not in `dirty`); queuedParts: the part
 *     names of the current user's. failures: [{sopInstanceUid, kind, part, error}], what of theirs failed after it was sent,
 *     counted in `dirty` again; objects: those of them that are no part's (images, registrations, a host's objects).
 *     discardable: how many of the failed ones discardFailed() would give up.
 *     statusSeq: counts the status lines set, over the page's life (a caller tells whether a call of its own set one).
 *     a part whose dirty() throws counts as one change that can't be saved, as nobody knows what changed in it: the question
 *     before leaving names it, and so does a save, which stores the other parts (skipped: {part, reason: "unknown", text}).
 *     dirty.measurements: the savable-unsaved changes plus the records that can't be saved (the badge number).
 *     downloaded: objects were downloaded (a DownloadSink, or Download instead), so they are not in the study's folder:
 *     the draft is kept, flagged `downloaded: true`, and cleared once a later session finds them part of the study.
 *   save({only?: [part names]}) -> Promise<{stored, queued?, failed, skipped, cancelled?}>   never rejects
 *     queued: as stored for the parts and the study; settled later (see "on its way to the server" below).
 *     A call while a save runs shares it, then runs once more only if a part still has savable dirt (records that can't
 *     be saved never make it run again). The order: DVIdentity.ensure (a cancelled name prompt stores nothing and leaves
 *     the draft as it is: {cancelled: true}) -> DVObjects.initObjects() once -> each selected part's build -> encode ->
 *     the objects into the draft (not for a download) -> sink.store(objects, {supersedes: the union of every object's
 *     marker supersedes in this call; a sink acting on it must apply it only to the objects it actually stored}) ->
 *     each part's onStored (only what was stored counts: a failed object leaves its records unsaved, and as the markers
 *     live inside the objects it supersedes nothing) ->
 *     source.addObjects(stored) when the source can, then studyStore.reloadStudyMetadata -> the status line -> the
 *     draft: cleared when nothing is left (savable or not; a DV_DRAFTS_UNAVAILABLE there is silent) and nothing was
 *     downloaded, else rewritten with the parts still dirty (every part, after a download). The identity, once ensure()
 *     gives it (or a later hydration finds it), claims the read-only records of that user's own stored GSPS before
 *     anything is planned: hydrated before the user was known, they must not read as deleted.
 *   finish(studyUid?) -> Promise<{saved, reason?, message?, stored, queued, failed, skipped, cancelled?}>   the host's save
 *     (session.save(), StudySaved in types/index.d.ts): save() of all parts until nothing is left that it could store, at most
 *     three times, and what came of it. Calls at the same time share one. Never rejects.
 *   storeObjects(objects, {supersedes}) -> Promise<{stored, failed}>   one-off builder outputs (SC, REG): encoded, stored,
 *     added to the source and the metadata reloaded, like a save.
 *   saveImage(controller) -> Promise<{stored, failed, skipped}>   the controller's shown image (controller.captureRgb) as a
 *     Secondary Capture through storeObjects; refused (empty result) when the sink has no "sc", and while a save runs (the
 *     status line says so). It goes to the study that imageStudies() has as chosen.
 *   imageStudies(controller) -> [{studyUid, label, chosen}]   the studies that an image of the pane can be saved to, newest
 *     first; [] where there is no choice (one study, or a sink without `otherStudies`): the open study. Chosen without a word of
 *     the reader: the open study when it has the modality of the pane's series, else the latest that has it.
 *   chooseImageStudy(controller, studyUid)   the reader's choice, for images of the study that the pane shows, while this one is open
 *   storeColours(look) -> Promise<boolean>   a pane's colour map or fusion as a presentation state (colour-state.js)
 *   storeRegistration(record, {fixedInstances, movingInstances}) -> Promise<boolean>   a frame pair's stored registration
 *     (registration-controller.js: {fixed, moving: {studyUid, seriesUid, forUid}, matrix, source}) as a Spatial Registration
 *     (DVObjects.buildRegistration: registrationType "manual" for a manual or captured one, "auto" for a rigid or automatic
 *     one) through storeObjects. It supersedes the user's REGs of the pair in force (DVObjects.ownInForce, set
 *     "reg:<moving FoR>|<fixed FoR>"). false: not stored (no "reg" in the sink, another one-off save running, no name
 *     given, a failure); every one of these but the first sets the status line.
 *   user() -> string   the current user key ("" while nobody is known)
 *   can(capability) -> boolean   whether the session's sink has it ("sc": the Save as DICOM buttons show)
 *   downloadInstead() -> Promise<{stored, failed}>   the last failed objects again, through a new DVSinks.DownloadSink;
 *     what downloads counts as stored (as with a DownloadSink session: the user keeps the files next to the study).
 *   downloadPart(name) -> Promise<{stored, failed}>   the unsaved work of a part as files (the Segments tab, when the sink has no "seg")
 *   changeName() -> Promise<{name, key} | null>   the name modal again (the Save menu's Change...); the previous user's records go
 *     read-only, the new user's become editable; null when cancelled or the identity can't be set. A name confirmed while a
 *     save runs (one started through the API while the modal was open) takes effect when that save is done.
 *   discardFailed() -> number   gives up what failed after it was sent and is no part's, and what the storage of a host without
 *     onStatus has all the same (the Save menu's Discard..., which asks first). -> how many
 *   unsavedText({onlyLost?}) -> string   what leaving the study would leave unsaved, for the question before it ("": nothing)
 *   wouldLose() -> boolean   whether the page's end, now, would lose work (session.unsaved()); without a sink every mark
 *                            is kept nowhere and counts (a slide's are saved and drafted as any other). A host may tell
 *                            this version by its name: it stays, with this meaning (else FEATURES of src/index.js)
 *   drafted() -> Promise<boolean>   what was changed so far is written now; once that is over: whether all of it is kept (session.drafted())
 *   keepDraft({ms?}) -> Promise   writes a pending draft and waits for it (5 s; no answer: failed), before onlyLost
 *   register(part) | part(name) | changed() (a part's own change: rewrite the draft, redraw the badge) | flushDraft() | close()
 *   reportPart(view) -> the "report" part over the Report tab (src/viewer/report-tab.js registers it): one Comprehensive SR
 *     (DVObjects.buildReportSr) per save, superseding the user's previous report SR (marker set "sr") and naming it as the
 *     predecessor; the tab's "Save report" saves it alone (save({only: ["report"]})). Its stored() is the saved state.
 *     With "Also save a PDF" ticked (and a sink with "pdf") the same save adds the report as an Encapsulated PDF
 *     (DVObjects.renderReportPdf + buildEncapsulatedPdf, series "Report PDF"), superseding the user's previous one (set "pdf").
 *     Unticked, the SR supersedes the user's current report PDF instead (an older PDF would misrepresent the report).
 *   part = {name, dirty() -> {savable: boolean | number, unsavable?: number}, build(ctx) -> {objects, skipped, onStored(
 *     {stored: [sop], failed: [{sopInstanceUid, error}]})}, draft() -> unknown,
 *     restore(draft, {gone: its notes, clean: only as it was sent, so newer work in the study wins}),
 *     skipped?() -> [{id, reason}]}
 *     ctx = {facts, metadata, user, by, now, saveId, can?}; user is the identity key (the marker's user, and the GSPS records' `by`),
 *     by the display name (the report record's `by`, shown as "Saved ... by <name>").
 *     optional, for what is on its way: sent(item) (an object of an earlier session that is on its way is the last one
 *     stored, and what the draft has as unsaved and is as it is in that object is saved), onSent() (what is on its way
 *     changed), build's `kept` ({sop: what sent() needs of that object}).
 *     optional, for versions (record-versions.js, draft-merge.js): gone() -> notes (what the draft can't show: the
 *     user's deletions, and saved versions whose history the study can't tell), restoreGone(notes) (those of a draft),
 *     settled() -> [{root, h}] (what is saved, or deleted: a draft's version that it is later than is done with),
 *     meet(written, notes, previousReport) (what another window has written to the draft: where this one's is what that
 *     was made from, it is taken over), several() -> {n, sops} (how many saves that show something are in force beside
 *     each other), withheld(only) -> why the part isn't saved now ("": it is).
 *     optional, for the study and the user: hydrate(metadata, {first}) (the study's metadata is loaded or changed;
 *     first: the first load) and onUser(key, previous) (the user became known or changed).
 *     On a name change the previous user's unsaved work (measurements, key image list, report) goes to their own draft
 *     entry and leaves the session; the new user's stored work, and their own draft entry, come in.
 *     optional, for bytes that a draft only names (segmentation-part.js): flush(draft) -> Promise<{draft, error}> before it is written,
 *     written(entries) after it, loaded() -> Promise.
 *     This file registers "measurements", "segmentations", "parametricMaps" and, when key images are active, "keyImages"; the Report tab registers reportPart.
 *
 * Drafts: DVHooks onMeasurementsChanged / onKeyImagesChanged and changed() debounce 500 ms into sink.saveDraft(studyUid,
 * {v: 2 (3 with segments or maps in it), users: {"<user key>": {parts: {name: part.draft()}, changedAt, gone?: {name: notes}, previousReport?: [text],
 * downloaded?, outbox?, clean?}}}): one draft per study with each user's work under their own key ("" for work made
 * before any name was known), the current user's entry holding every part that has dirt (none: their entry is removed;
 * no entry left: saveDraft(uid, null)). A DV_DRAFT_TOO_LARGE or DV_DRAFT_QUOTA rejection is put on the status line and
 * in lastError (kind "draft"); the work stays in memory. What a page that goes hasn't written is handed to the sink in that
 * turn ("as the page goes"). A draft of a newer version of the viewer (v > 2) is neither
 * read nor written over.
 * Unsaved work is never copied across users and never overwritten. At init the "" entry (and a v1 draft {v: 1, user?,
 * parts} without a user) is restored; once the user is known (at init, or named later) that work is theirs: it moves into
 * their entry, the "" entry goes, and their own entry is merged in (draft-merge.js). One rule for all of it: a version
 * that another one was made from is replaced by it, two that don't know of each other are both kept, equal ones are
 * one, and nothing is taken for deleted because it isn't there: a deletion is a note of its own, and names the version
 * that it deleted. A version's history is in its part's `hist`; a draft without any (an earlier viewer's) shows too
 * much rather than too little. Of two texts of the report the later one is in the fields and the other one in the
 * entry's previousReport; the Report tab shows both. Another user's
 * entry is never restored, never saved under this user's name and never dropped. A name change writes the previous
 * user's entry and only once that write succeeded takes their work out of the session (their unsaved records are
 * removed, their stored ones go read-only); if it can't be written their work stays on the page, read-only, and a name
 * change from the Save menu is refused while their unsaved key images or report would be lost (a host's change, which
 * can't be refused, holds them for that user instead: c.held, see heldOf). Then the new user's own entry is restored.
 *
 * What this session stored counts as stored even when the study's metadata doesn't list it (a host source without
 * addObjects): each part remembers its last save, so the part is clean afterwards and the next save supersedes it.
 *
 * Write permission: a sink with requestWritePermission() (DirectorySink) is asked synchronously in save(), saveImage() and
 * storeRegistration(), so the browser's prompt has the click's user activation; a refusal fails that save's objects and
 * the next save asks again.
 *
 * What is in force is said by the markers, never by a time: an object that another one of the same person names isn't.
 * Two computers that didn't know of each other leave several objects of a set in force (tellSeveral): measurements are
 * shown together and count as unsaved; of key images, reports and registrations the newest is shown. The next save
 * supersedes those that the reader has been shown or told of. Of reports the reader chooses first (report-part.js).
 * Before a save the draft is read again for what other windows wrote (meetBeforeSave), and the study for what they
 * saved. A report is saved only when it was edited in this window, or with the Report tab's own Save report.
 *
 * Measurements: planned by DVMeasurementSave.planSeriesSave against the user's own stored GSPS and slide SRs,
 * built by DVObjects.planMeasurementGsps (a slide series' as a slide SR, src/core/objects/slide-sr.js). A series whose measurements can no longer have a GSPS (or have all been
 * deleted) gets a tombstone over its old one; with them goes the measurement report (measurement-report-part.js). The records that can't be saved are reported and stay in the draft.
 * Hydration (measurement-part.js) runs once the study's metadata is loaded and on every
 * dv:study-metadata-changed: a stored version is shown unless one here was made from it or the user deleted it here.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVStudySave = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const inNode = typeof module === "object" && module.exports;
  const Versions = inNode ? require("./record-versions.js") : root.DVRecordVersions;
  const DraftMerge = inNode ? require("./draft-merge.js") : root.DVDraftMerge;
  const Outbox = inNode ? require("./study-outbox.js") : root.DVStudyOutbox;
  const MeasurementPart = inNode ? require("./measurement-part.js") : root.DVMeasurementPart;
  const KeyImagePart = inNode ? require("./key-image-part.js") : root.DVKeyImagePart;
  const ReportPart = inNode ? require("./report-part.js") : root.DVReportPart;
  const ParametricMapOwn = inNode ? require("./parametric-map-own.js") : root.DVParametricMapOwn;
  const SegmentationPart = inNode ? require("./segmentation-part.js") : root.DVSegmentationPart;
  const { hasWork } = DraftMerge;

  const DEBOUNCE_MS = 500;
  const LOAD_POLL_MS = 500;
  const LOAD_POLL_TRIES = 240;
  const MARKER_TAG = "00992011"; // (0099,2011) under DCMNORM VIEWER at (0099,0020): common.js PRIVATE.markerTag
  const RECORDS_TAG = "00992010";

  // Why something was not saved, by the reason's code; an unknown code as it is.
  function skipText(reason) {
    switch (reason) {
      case "mpr": return "MPR";
      case "image_size_unknown": return t("image size unknown");
      case "sop_class_unknown": return t("image type unknown");
      case "not_drawable": return t("incomplete");
      case "series_mismatch": return t("series mismatch");
      case "not_in_study": return t("not in the study");
      case "other_study": return t("another study");
      case "pdf_failed": return t("the PDF could not be made");
      case "not_image": return t("not an image");
      case "bad_frame": return t("no such frame");
      case "no_seg_sink": return t("this storage takes no segmentations");
      case "no_pm_sink": return t("this storage takes no parametric maps");
      case "seg_overlap": return t("segments overlap, which a label map can't have");
      case "seg_no_place": return t("contours need images with a place in the patient");
      case "seg_slide": return t("on a slide that doesn't say how large its pixels are");
      case "still_loading": return t("still being read");
      case "no_sr_sink": return t("on a slide: this storage takes no SR");
      default: return String(reason || "unknown");
    }
  }
  // "2 measurements not saved (reasons)", by the part.
  function partNotSaved(name, n, reasons) {
    if (name === "measurements") return tn("{n} measurement not saved ({reasons})", "{n} measurements not saved ({reasons})", n, { reasons });
    if (name === "keyImages") return tn("{n} key image not saved ({reasons})", "{n} key images not saved ({reasons})", n, { reasons });
    if (name === "segmentations") return tn("{n} segmentation not saved ({reasons})", "{n} segmentations not saved ({reasons})", n, { reasons });
    if (name === "parametricMaps") return tn("{n} parametric map not saved ({reasons})", "{n} parametric maps not saved ({reasons})", n, { reasons });
    if (name === "report") return tn("{n} report item not saved ({reasons})", "{n} report items not saved ({reasons})", n, { reasons });
    return tn("{n} item not saved ({reasons})", "{n} items not saved ({reasons})", n, { reasons });
  }
  // "a or b or c"
  const orList = (list) => list.reduce((a, b) => t("{a} or {b}", { a, b }));

  const parts = new Map();
  let ctx = null;
  // Status lines set, over the page's life: never reset by a close() and init() (a caller comparing it across a store
  // that outlived its controller must not see it go back).
  let statusCount = 0;
  // The reader's changes to their work, over the page's life: a caller compares two counts to learn whether any came
  // in between.
  let editCount = 0;

  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const num = (v) => (v === true ? 1 : typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const msg = (e) => String((e && e.message) || e || "error");
  const emptyResult = (extra) => ({ stored: [], failed: [], skipped: [], ...(extra || {}) });

  // ---- dependencies (globals in the page; tests pass their own) ----

  const dep = (name, global) => (ctx && ctx.deps[name]) || root[global] || null;
  const objectsApi = () => dep("objects", "DVObjects");
  const measurementSave = () => dep("measurementSave", "DVMeasurementSave");
  const identityApi = () => dep("identityApi", "DVIdentity");
  const hooksApi = () => dep("hooks", "DVHooks");
  const keyImagesApi = () => (ctx && ctx.deps.keyImages) || DV.KeyImages || null;
  function downloadSinkClass() {
    if (ctx && ctx.deps.DownloadSink) return ctx.deps.DownloadSink;
    return root.DVSinks && root.DVSinks.DownloadSink ? root.DVSinks.DownloadSink : null;
  }
  const later = (fn, ms) => ((ctx && ctx.deps.setTimeout) || setTimeout)(fn, ms);
  const cancel = (id) => ((ctx && ctx.deps.clearTimeout) || clearTimeout)(id);

  // Of the study `c`: nothing once it is closed (the status line is the page's, or the next study's).
  // waits: the line says that something is on its way, until it has arrived (renewLine).
  function setStatus(c, text, waits = false) {
    if (!c || ctx !== c) return;
    c.waits = waits;
    c.doneLine = null; // a later line wins over the one a save holds back
    ctx.status = text;
    statusCount += 1;
    ctx.statusSeq = statusCount;
    try {
      ctx.setStatus(text);
    } catch (error) {
      /* a status line that throws: the state still has it */
    }
    notify();
  }

  // The line that ends a save is shown when the save is done (settle): until then closing the viewer would still ask,
  // so the status line may not say it is saved. Outside a save it is shown at once. line() -> [text, waits]: asked when it is
  // shown, as what it says is on its way may have arrived while the draft was written.
  function sayDone(c, line) {
    if (!c || ctx !== c) return;
    if (c.saving) c.doneLine = line;
    else setStatus(c, ...line());
  }

  function defaultSetStatus(text) {
    if (typeof DV.setStatusText === "function") DV.setStatusText(text);
  }

  // What `promise` gives, or undefined as soon as the study `c` is closed.
  const unlessClosed = (c, promise) => Promise.race([promise, c.closed]);

  // ---- the study ----

  function entry() {
    const s = ctx && ctx.studyStore;
    return s && typeof s.getEntry === "function" ? s.getEntry(ctx.studyUid) : null;
  }

  // The loaded metadata once the study's own load is done (polls for the entry: init runs before the load starts).
  async function whenLoaded(c) {
    for (let i = 0; ctx === c && i < LOAD_POLL_TRIES; i += 1) {
      const e = entry();
      if (e && e.loadPromise) {
        const loaded = await e.loadPromise;
        return (loaded && loaded.metadata) || e.metadata || null;
      }
      await new Promise((r) => later(r, LOAD_POLL_MS));
    }
    return null;
  }

  function currentMetadata() {
    const e = entry();
    return e && e.metadata ? e.metadata : null;
  }

  // The patient and study facts every object copies: from the first instance of the study it is for (the open one).
  function factsOf(metadata, studyUid = ctx.studyUid) {
    for (const series of (metadata && metadata.series) || []) {
      for (const inst of series.instances || []) {
        if (!inst) continue;
        const { instances, ...seriesFields } = series; // eslint-disable-line no-unused-vars
        return objectsApi().studyFacts({ StudyInstanceUID: studyUid, ...seriesFields, ...inst });
      }
    }
    return objectsApi().studyFacts({ StudyInstanceUID: studyUid });
  }

  // ---- which study a saved image goes to ----

  // What the viewer or another workstation made of images: it says nothing of the kind of exam.
  const MADE_OF_IMAGES = new Set(["", "OT", "SC", "PR", "KO", "SR", "SEG", "REG", "DOC"]);
  const modalityOf = (value) => String((Array.isArray(value) ? value[0] : value) || "").trim().toUpperCase();
  const shownStudyOf = (controller) => String((controller && controller.studyEntry && controller.studyEntry.studyInstanceUID) || "");

  // The patient's studies that can be shown, newest first; [] when the sink takes only the open study's objects.
  function patientStudies(c) {
    if (c.sink.otherStudies !== true || typeof c.studies !== "function") return [];
    const when = (s) => `${s.studyDate || ""}${s.studyTime || ""}`;
    return (c.studies() || []).filter((s) => s && s.studyInstanceUID && !s.refusal).sort((a, b) => when(b).localeCompare(when(a)));
  }

  function hasModality(c, study, modality) {
    if ((study.modalities || []).some((m) => modalityOf(m) === modality)) return true;
    // What the list says of the open study may be from before all of it was here.
    return study.studyInstanceUID === c.studyUid && ((currentMetadata() || {}).series || []).some((s) => modalityOf(s.Modality) === modality);
  }

  function imageStudyOf(c, controller, studies = patientStudies(c)) {
    const has = (uid) => studies.some((s) => s.studyInstanceUID === uid);
    const shown = shownStudyOf(controller);
    if (studies.length < 2 || !has(shown)) return c.studyUid;
    const chosen = c.imageStudy.get(shown);
    if (chosen && has(chosen)) return chosen;
    const modality = modalityOf(controller.selectedSeries && controller.selectedSeries.modality);
    if (MADE_OF_IMAGES.has(modality)) return shown;
    const same = studies.filter((s) => hasModality(c, s, modality)).map((s) => s.studyInstanceUID);
    return same.includes(c.studyUid) ? c.studyUid : same[0] || shown;
  }

  function studyLabel(study) {
    const date = String(study.studyDate || "");
    const said = [date && root.DVDateFormat ? root.DVDateFormat.format(date) : date, String(study.studyDescription || "").trim()].filter(Boolean);
    return said.join(" ") || (study.modalities || []).join(", ") || study.studyInstanceUID;
  }

  function imageStudies(controller) {
    const c = ctx;
    if (!c || !controller) return [];
    const studies = patientStudies(c);
    if (studies.length < 2 || !studies.some((s) => s.studyInstanceUID === shownStudyOf(controller))) return [];
    const target = imageStudyOf(c, controller, studies);
    return studies.map((s) => ({ studyUid: s.studyInstanceUID, label: studyLabel(s), chosen: s.studyInstanceUID === target }));
  }

  function chooseImageStudy(controller, studyUid) {
    if (!imageStudies(controller).some((s) => s.studyUid === studyUid)) return;
    ctx.imageStudy.set(shownStudyOf(controller), studyUid);
    notify();
  }

  // The loaded metadata of the study an image goes to.
  async function metadataFor(c, studyUid) {
    if (studyUid === c.studyUid) {
      const e = entry();
      if (e && e.loadPromise) await unlessClosed(c, e.loadPromise);
      return currentMetadata();
    }
    const loaded = await unlessClosed(c, c.studyStore.getOrLoadStudy(studyUid));
    if (ctx !== c) return null;
    // Whose it is may be known only now that its header is read.
    const { refusal } = (c.studies() || []).find((s) => s.studyInstanceUID === studyUid) || {};
    if (refusal) throw new Error(refusal);
    return loaded && loaded.metadata;
  }

  function newSaveId(now) {
    const bytes = new Uint8Array(8);
    root.crypto.getRandomValues(bytes);
    return `${now.getTime().toString(36)}-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  // The user key (identity id or name, lower-case) without asking: "" when nobody is known yet.
  async function currentUserKey(c) {
    try {
      const who = c.identity && typeof c.identity.current === "function" ? await c.identity.current() : null;
      if (!who || !who.name) return "";
      const key = String(who.id || who.name).toLowerCase();
      c.names.set(key, String(who.name));
      return key;
    } catch (error) {
      return "";
    }
  }

  // The user is `key` from now on. When that is news, the read-only records hydrated as someone else's that are this
  // user's become editable (no change event, gsps kept), and their GSPS are known: before anything is planned.
  // Unsaved work is never copied across users and never overwritten:
  //   - work made before any name was known ("") is this user's: it moves into their entry, and an earlier entry of theirs
  //     is merged into it (adoptEntry);
  //   - a different user than before (the name changed from the Save menu): the previous user's work is written to their
  //     own entry and, once that write succeeded, leaves the session (their unsaved records are removed, their saved ones go
  //     read-only, the key image list and the report go back to the new user's stored ones); then the new user's own
  //     entry is restored. When it can't be kept (no drafts, storage full or blocked), their measurements stay on the page,
  //     read-only under their name; with unsaved key images or report text, `refuseUnkept` (the Save menu's Change...)
  //     refuses the change instead.
  // -> {refused?: true, brought?: {measurements, keyImages, report}} (what a merge brought into the session).
  async function becomeUser(c, key, { refuseUnkept = false } = {}) {
    if (!key || key === c.me) return {};
    const MS = measurementSave();
    const previous = c.me;
    let unkept = null;
    if (previous) {
      const snap = draftSnapshot(c);
      let wrote = null; // the entry last written for them
      if (snap.entry && !hasWork(snap.entry)) {
        if (canDraft(c)) queueDraft(c, snap, { quiet: true }); // only what was deleted
      } else if (snap.entry && !c.restoring) {
        if (!canDraft(c)) unkept = t("this page keeps no drafts");
        else {
          // Written again while the user changed their work during the write (until it holds what is on the page).
          // Still changing after the last round: not all of it is in the draft, so it is held on the page instead.
          let written = snap;
          unkept = t("it kept changing while it was written");
          for (let i = 0; i < 5; i += 1) {
            const kept = await inTime(c, queueDraft(c, written, { quiet: true }), LATE);
            if (kept === LATE || !kept) {
              unkept = kept === LATE ? t("the draft store doesn't answer") : draftReason(c.lastDraftError);
              break;
            }
            if (ctx !== c || c.me !== previous) return {};
            wrote = written.entry;
            const now = draftSnapshot(c);
            if (JSON.stringify(now.entry) === JSON.stringify(written.entry)) {
              unkept = null;
              break;
            }
            written = now;
          }
        }
        if (ctx !== c || c.me !== previous) return {};
      }
      const prevName = nameOf(c, previous);
      // Their key images and report stay in the fields, held for them: while someone else is the user they are not
      // that user's unsaved work (never built, never in that user's draft).
      const hold = (names) => {
        for (const n of names) {
          if (c.held.has(n)) continue;
          // Their work as it is now (its base: their stored object), frozen: what their draft gets, and what their page
          // shows when they are back. Edits to the held fields meanwhile (read-only in the UI) are never theirs. When the
          // copy can't be made (the part's draft() throws) the hold is still set, with no copy: nothing goes to their
          // draft for it, the fields stay as they are, and only their return or Discard ends it.
          let draft = null;
          try {
            draft = JSON.parse(JSON.stringify(parts.get(n).draft()));
          } catch (error) {
            if (root.console) root.console.warn(`[save] the ${n} part's held copy could not be made:`, error);
            draft = null;
          }
          const held = { key: previous, name: prevName, draft, gone: draft ? goneOf(parts.get(n)) : {} };
          // No copy: the report's ticks are still frozen (resolved now, while the records are still theirs).
          if (!draft && typeof parts.get(n).heldTicks === "function") {
            try {
              held.ticks = parts.get(n).heldTicks();
            } catch (error) {
              held.ticks = null;
            }
          }
          c.held.set(n, held);
        }
      };
      // Dirty key images or report missing from what was written (their draft() threw, so the snapshot left them out):
      // not kept either. Held as the unkept ones are, or the change refused.
      const dropped = unkept === null && !c.restoring
        ? HOLDABLE.filter((n) => parts.has(n) && !c.held.has(n) && unsavedOrUnknown(parts.get(n)) &&
          !(wrote && wrote.parts && wrote.parts[n] !== undefined))
        : [];
      if (dropped.length) {
        const why = t("its draft could not be made");
        if (refuseUnkept) {
          setStatus(c, t("The name was not changed: {name}'s unsaved {parts} could not be kept as a draft ({why}); save them first", { name: prevName, parts: partsText(dropped), why }));
          return { refused: true };
        }
        hold(dropped);
        setStatus(c, heldUnkept(prevName, dropped, why));
      }
      if (unkept !== null) {
        const others = HOLDABLE.filter((n) => parts.has(n) && unsavedOrUnknown(parts.get(n)));
        if (others.length && refuseUnkept) {
          const said = { name: prevName, parts: partsText(others), why: unkept };
          setStatus(c, others.some((n) => savableOrUnknown(parts.get(n)))
            ? t("The name was not changed: {name}'s unsaved {parts} could not be kept as a draft ({why}); save them first", said)
            : t("The name was not changed: {name}'s unsaved {parts} could not be kept as a draft ({why}), and can't be saved here; download or delete them first", said));
          return { refused: true };
        }
        hold(others);
        // Kept on the page instead: every record of theirs read-only under their name (never saved as the next user's).
        const measured = parts.has("measurements") && savableOrUnknown(parts.get("measurements"));
        if (MS && typeof MS.releaseOwn === "function") MS.releaseOwn(previous, MS.ownRecords().map((r) => r.id));
        const said = [];
        if (measured) said.push(measuredUnkept(prevName, unkept));
        if (others.length) {
          said.push(heldUnkept(prevName, others, unkept));
        }
        if (said.length) setStatus(c, said.join("; "));
      } else if (parts.has("measurements") && unknownOf([parts.get("measurements")]).length) {
        // Not in their draft, whatever it has of the others.
        if (MS && typeof MS.releaseOwn === "function") MS.releaseOwn(previous, MS.ownRecords().map((r) => r.id));
        const text = measuredUnkept(prevName, t("its draft could not be made"));
        setStatus(c, dropped.length ? `${c.status}; ${text}` : text);
      } else {
        // Records never saved (no GSPS, no owner) leave the session; the rest (stored, or stored and edited since) go
        // read-only under the previous user's name.
        if (MS && typeof MS.ownRecords === "function" && typeof MS.applyRecords === "function") {
          const kept = new Set(MS.ownRecords().filter((r) => r.gsps || r.owner).map((r) => r.id));
          MS.applyRecords(MS.workspaceRecords().filter((w) => kept.has(w.id)));
        }
        if (MS && typeof MS.releaseOwn === "function") MS.releaseOwn(previous);
      }
      c.draft = null;
      c.changedAt = 0;
      c.previousReport = [];
      c.downloaded = false;
      c.downloadedHere = false;
    }
    c.me = key;
    for (const item of c.out.values()) if (item.user === "") item.user = key; // sent before any name was known
    // Parts held without a copy that come back with their owner: their fields are the owner's newest work, never put
    // under an older copy from her draft (adoptEntry below).
    const liveBack = new Set();
    for (const p of parts.values()) {
      if (typeof p.onUser !== "function") continue;
      try {
        // A held part keeps its fields (its user's work): held from this change on, or held earlier for someone else, or
        // its user back (the hold ends: theirs again).
        const hold = c.held.get(p.name);
        // Held for someone else: the fields stay as they are, never synced with this user's stored work (endHold does that).
        if (hold && hold.key !== key) continue;
        if (hold) c.held.delete(p.name);
        if (hold && hold.key === key && !hold.draft) liveBack.add(p.name);
        // A part not held is clean (a dirty one was held above), so it always resets to the new user: what this session
        // saved for the previous user is never the new user's base, nor superseded as theirs.
        p.onUser(key, hold ? undefined : previous);
        if (hold && hold.key === key && !hold.draft && hold.ticks && typeof p.heldTicksBack === "function") p.heldTicksBack(hold.ticks);
        // Their held work back as it was when the hold began.
        if (hold && hold.key === key && hold.draft) {
          c.restoring = true;
          try {
            p.restore(JSON.parse(JSON.stringify(hold.draft)), { gone: hold.gone });
          } finally {
            c.restoring = false;
          }
        }
      } catch (error) {
        if (root.console) root.console.warn(`[save] the ${p.name} part could not take the new user:`, error);
      }
    }
    heldChanged(c);
    if (MS && typeof MS.claimOwn === "function") MS.claimOwn(key);
    // The user's own entry (from an earlier session, or written here before a name change): merged into the session's work.
    if (!c.sink || typeof c.sink.loadDraft !== "function") return {};
    await inTime(c, c.draftChain);
    const read = await readInTime(c);
    const entries = read || dict();
    if (ctx !== c || c.me !== key) return {};
    const sent = takeOutbox(c, entries[key], key);
    const clean = (entries[key] && entries[key].clean) || [];
    if (!entries[key]) {
      adoptSent(c);
      // The work made before the name moves now (the "" entry goes), not only at the next change.
      if (c.draftKey === "" && canDraft(c)) await inTime(c, writeDraft(c));
      return {};
    }
    // Written back at once when there is something to merge or move ("" goes); else it stays as stored until a change.
    const write = !!draftSnapshot(c).entry || c.draftKey === "";
    const brought = adoptEntry(c, entries[key], key, liveBack);
    adoptSent(c);
    if (c.started) {
      reviewSent(c);
      bringNewer(clean);
    }
    if (write && canDraft(c)) await inTime(c, writeDraft(c));
    if (ctx !== c) return {};
    const said = broughtText(brought);
    const over = kiOverNow();
    const text = [said && t("Your earlier unsaved work was brought in: {what}", { what: said }), over].filter(Boolean).join("; ");
    // What was being saved may be in the study meanwhile: said once that is known (start).
    if (text && sent && !c.started) c.sayOnceLoaded = text;
    else if (text) setStatus(c, text);
    if (brought.reportKept)
      setStatus(c, t("Another unsaved text of your report is in your draft: the newer one is on the page, and the Report tab shows both"));
    return { brought: said ? brought : null };
  }

  const nameOf = (c, key) => (c.names.get(key) || key);
  // The parts whose work stays on the page, held for its user, when no draft can take it.
  const HOLDABLE = ["keyImages", "report", "segmentations", "parametricMaps"];
  function partsText(names) {
    if (names.length === 2 && names.includes("keyImages") && names.includes("report")) return t("key images and report");
    const one = { keyImages: () => t("key images"), report: () => t("report"), segmentations: () => t("segmentations"), parametricMaps: () => t("parametric maps") };
    return HOLDABLE.filter((n) => names.includes(n)).map((n) => one[n]()).reduce((a, b) => t("{a} and {b}", { a, b }));
  }
  // "Ana's unsaved report could not be kept as a draft (why): ..." of held parts, and of measurements.
  const heldUnkept = (name, names, why) =>
    t("{name}'s unsaved {parts} could not be kept as a draft ({why}): they stay on the page, held for {name} and not saved as yours; {keep}", {
      name, parts: partsText(names), why, keep: keepText(name),
    });
  const measuredUnkept = (name, why) =>
    t("{name}'s unsaved measurements could not be kept as a draft ({why}): they stay on the page, read-only", { name, why });

  // The hold on a part's fields when it is another user's (see becomeUser): {key, name, draft} or null. A hold ends when
  // its user is back, with Discard held work, or once its frozen draft is written into its user's draft entry.
  function heldOf(p) {
    const c = ctx;
    const hold = c && c.held && c.held.get(p.name);
    if (!hold) return null;
    if (hold.key === c.me) {
      c.held.delete(p.name);
      return null;
    }
    return hold;
  }

  // The status line for held work among `list` (parts), or "".
  function heldText(list) {
    const byUser = new Map();
    for (const p of list) {
      const hold = heldOf(p);
      if (hold) byUser.set(hold.name, [...(byUser.get(hold.name) || []), p.name]);
    }
    return [...byUser].map(([who, names]) => t("{name}'s unsaved {parts} are held on the page, not saved as yours; {keep}", { name: who, parts: partsText(names), keep: keepText(who) })).join("; ");
  }

  const keepText = (who) => t("to keep them, switch back to {name} and save; to drop them, use Discard held work", { name: who });

  // The held parts with work, by part name -> the display name of whose it is (state().held).
  function heldNow() {
    const out = {};
    for (const p of parts.values()) {
      const hold = heldOf(p);
      if (hold) out[p.name] = hold.name;
    }
    return out;
  }

  // Each part is told its hold (onHeld(hold | null): the Report tab's and key image panel's notice); the Save button redraws.
  function heldChanged(c) {
    if (!c || ctx !== c) return;
    for (const p of parts.values()) {
      if (typeof p.onHeld !== "function") continue;
      const hold = heldOf(p);
      try {
        p.onHeld(hold || null);
      } catch (error) {
        if (root.console) root.console.warn(`[save] the ${p.name} part could not show its hold:`, error);
      }
    }
    notify();
  }

  // A hold ended (discarded, or written into its owner's draft): the part shows the current user's own work again, their
  // stored one and their own draft of it.
  function endHold(c, p, hold) {
    c.held.delete(p.name);
    try {
      if (typeof p.onUser === "function") p.onUser(c.me, hold.key);
    } catch (error) {
      if (root.console) root.console.warn(`[save] the ${p.name} part could not end its hold:`, error);
    }
    if (c.draft && c.draft.parts && c.draft.parts[p.name] != null) {
      c.restoring = true;
      try {
        restorePart(p);
      } finally {
        c.restoring = false;
      }
    }
  }

  // "Ana's unsaved report was discarded" / "key images and report were".
  const several = (names) => names.length > 1 || names[0] !== "report";
  const heldDiscarded = (who, names) =>
    several(names)
      ? t("{name}'s unsaved {parts} were discarded", { name: who, parts: partsText(names) })
      : t("{name}'s unsaved {parts} was discarded", { name: who, parts: partsText(names) });
  const heldKept = (who, names) =>
    several(names)
      ? t("{name}'s unsaved {parts} were kept in {name}'s draft; the page shows your own work again", { name: who, parts: partsText(names) })
      : t("{name}'s unsaved {parts} was kept in {name}'s draft; the page shows your own work again", { name: who, parts: partsText(names) });

  // Discard held work (the Report tab's and key image panel's notice; the UI confirms first): the parts named (all when
  // none are) drop the other user's held work and show the current user's own again. -> whether anything was discarded.
  function discardHeld(names) {
    const c = ctx;
    if (!c) return false;
    const byUser = new Map();
    for (const p of [...parts.values()]) {
      if (Array.isArray(names) && !names.includes(p.name)) continue;
      const hold = heldOf(p);
      if (!hold) continue;
      endHold(c, p, hold);
      byUser.set(hold.name, [...(byUser.get(hold.name) || []), p.name]);
    }
    if (!byUser.size) return false;
    setStatus(c, [...byUser].map(([who, n]) => heldDiscarded(who, n.sort())).join("; "));
    heldChanged(c);
    return true;
  }

  // "2 measurements, 1 key image, the report" for what a merge brought into the session, or "".
  function broughtText(b) {
    const out = [];
    if (b.measurements) out.push(tn("{n} measurement", "{n} measurements", b.measurements));
    if (b.keyImages) out.push(tn("{n} key image", "{n} key images", b.keyImages));
    if (b.segmentations) out.push(tn("{n} segmentation", "{n} segmentations", b.segmentations));
    if (b.parametricMaps) out.push(tn("{n} parametric map", "{n} parametric maps", b.parametricMaps));
    if (b.report) out.push(t("the report"));
    return out.join(", ");
  }

  // ---- merging drafts ----

  const entryTime = (e) => (isObj(e) && Number.isFinite(e.changedAt) ? e.changedAt : 0);
  const kiKey = (r) => {
    const api = keyImagesApi();
    return api && typeof api.refKey === "function" ? api.refKey(r) : JSON.stringify([r && r.sop, r && r.frame]);
  };

  const nonEmpty = (v) => isObj(v) && Object.keys(v).length > 0;
  // This viewer's copy of an entry (or the newer write) and the stored one, as one (draft-merge.js).
  const mergeEntries = (a, b, opts) => DraftMerge.mergeEntries(a, b, { ...(opts || {}), keyOf: kiKey });
  const plain = (merged) => {
    delete merged._merge;
    return merged;
  };
  const copyOf = (v) => JSON.parse(JSON.stringify(v));

  // A stored entry of the user merged into the session's work: the parts it has are restored as merged.
  // -> {measurements, keyImages, report, reportKept}: what it brought in.
  // `keepLive`: part names whose fields stay as they are (newer than the entry's copy, though the snapshot can't show it).
  function adoptEntry(c, stored, key, keepLive = new Set()) {
    // The session's side: its parts with dirt, and every record of its own (a stored one too: the restore keeps only the
    // records it lists).
    const snap = draftSnapshot(c);
    const live = snap.entry || { parts: {}, changedAt: c.changedAt || 0 };
    // Kept live only while the snapshot can't show the part (its draft still fails); else the merge decides.
    keepLive = new Set([...keepLive].filter((n) => live.parts[n] === undefined));
    const mp = parts.get("measurements");
    if (mp && live.parts.measurements === undefined) live.parts.measurements = mp.draft();
    const merged = mergeEntries(live, stored, { settled: snap.settled });
    const info = merged._merge;
    c.draft = { ...plain(merged), user: key };
    // All of the stored entry is in the session now: later changes to it are another tab's.
    c.ownBase.set(key, copyOf(stored));
    c.changedAt = merged.changedAt;
    c.downloaded = !!merged.downloaded;
    c.previousReport = Array.isArray(merged.previousReport) ? merged.previousReport : [];
    c.restoring = true;
    try {
      for (const p of parts.values()) {
        if (heldOf(p) || keepLive.has(p.name)) continue;
        if (stored.parts && stored.parts[p.name] !== undefined && merged.parts[p.name] !== undefined) restorePart(p);
        else restoreGone(p);
      }
    } finally {
      c.restoring = false;
    }
    notify();
    // What is only on its way was not unsaved.
    const sent = new Set(Array.isArray(stored.clean) ? stored.clean : []);
    return {
      measurements: sent.has("measurements") ? 0 : info.measurements,
      keyImages: keepLive.has("keyImages") || sent.has("keyImages") ? 0 : info.keyImages,
      segmentations: keepLive.has("segmentations") || sent.has("segmentations") ? 0 : info.segmentations,
      parametricMaps: keepLive.has("parametricMaps") || sent.has("parametricMaps") ? 0 : info.parametricMaps,
      report: keepLive.has("report") || sent.has("report") ? false : info.report,
      reportKept: keepLive.has("report") ? false : info.reportKept,
    };
  }

  // Only notes of what is gone came with the draft for this part.
  function restoreGone(p) {
    const notes = ctx.draft && ctx.draft.gone ? ctx.draft.gone[p.name] : null;
    if (notes && typeof p.restoreGone === "function") p.restoreGone(notes);
  }

  function objectsReady(c) {
    if (!c.objectsReady) {
      c.objectsReady = Promise.resolve()
        .then(() => objectsApi().initObjects())
        .catch((error) => {
          c.objectsReady = null;
          throw error;
        });
    }
    return c.objectsReady;
  }

  function markerJson(obj) {
    const el = obj && obj.dataset && obj.dataset[MARKER_TAG];
    try {
      const m = el && Array.isArray(el.Value) ? JSON.parse(el.Value[0]) : null;
      return isObj(m) ? m : null;
    } catch (error) {
      return null;
    }
  }

  function recordsJson(obj) {
    const el = obj && obj.dataset && obj.dataset[RECORDS_TAG];
    try {
      const r = el && Array.isArray(el.Value) ? JSON.parse(el.Value[0]) : null;
      return isObj(r) ? r : null;
    } catch (error) {
      return null;
    }
  }

  function recordIds(obj) {
    const el = obj && obj.dataset && obj.dataset[RECORDS_TAG];
    try {
      const r = el && Array.isArray(el.Value) ? JSON.parse(el.Value[0]) : null;
      return r && Array.isArray(r.measurements) ? r.measurements.filter(isObj).map((m) => String(m.id)) : [];
    } catch (error) {
      return [];
    }
  }

  // ---- parts ----

  // The user's objects of `set` in force: the study's, but for what the one that this session stored last (`here`: {sop, supersedes})
  // replaced, as a host's study needn't list that one.
  function inForce(metadata, user, set, here) {
    if (!metadata || !user) return [];
    return objectsApi().ownInForce(metadata, user, set).filter((o) => o.set === set && !(here && here.supersedes && here.supersedes.includes(o.sop)));
  }
  const savedAtOf = (o) => String((o && o.marker && o.marker.savedAt) || "");
  const newestOf = (list) => list.reduce((best, o) => {
    const [a, b] = [savedAtOf(o), savedAtOf(best)];
    return !best || a > b || (a === b && Number(o.instance.InstanceNumber || 0) > Number(best.instance.InstanceNumber || 0)) ? o : best;
  }, null);
  // Of what this session stored last and an object on its way: the one that replaces the other, else the newer. `last` may be null.
  const laterSent = (last, item) =>
    !last || (!(last.supersedes || []).includes(item.sop) && (item.supersedes.includes(last.sop) || last.savedAt < savedAtOf(item)));

  function rawDirty(p) {
    try {
      const d = p.dirty() || {};
      return { savable: num(d.savable), unsavable: num(d.unsavable) };
    } catch (error) {
      // What changed can't be worked out: unsaved work that can't be saved, so that nothing leaves it without a word.
      return { savable: 0, unsavable: 1, error: error || new Error("unknown") };
    }
  }

  // Unsaved and savable, failing closed: a part whose dirty() throws counts as dirty (a user change never resets it).
  const savableOrUnknown = (p) => {
    const d = dirtyOf(p);
    return !!(d.savable || d.error);
  };

  // Also what can't be saved here: with the user it would leave the page.
  const unsavedOrUnknown = (p) => {
    const d = dirtyOf(p);
    return !!(d.savable || d.unsavable || d.error);
  };

  // A part's changes since its last save: what a save builds. Of the current user: a part held for another user has none (see
  // heldOf).
  function changedOf(p) {
    if (heldOf(p)) return { savable: 0, unsavable: 0 }; // ends only with its user back, Discard held work or their draft
    return rawDirty(p);
  }

  // A part's unsaved work: its changes, and what was sent and failed later (a save sends that again).
  function dirtyOf(p) {
    const d = changedOf(p);
    if (!ctx || !ctx.out.size || heldOf(p)) return d;
    const failed = failedSent(ctx, [p.name]);
    const isReport = (item) => item.marker.set === "measurement-report";
    const savable = d.savable + failed.filter((item) => !isReport(item)).reduce((n, item) => n + failedCount(item), 0);
    // The report of the measurements is no work of its own: it counts when it is all that is left to save.
    return { ...d, savable: savable || (failed.some((item) => isReport(item) && failedCount(item)) ? 1 : 0) };
  }

  function workOf(p) {
    if (p.name === "measurements") return t("measurements");
    if (p.name === "keyImages") return t("key images");
    if (p.name === "report") return t("report");
    if (p.name === "segmentations") return t("segmentations");
    if (p.name === "parametricMaps") return t("parametric maps");
    return t("other work");
  }
  // A part that a save leaves out because of an error, for the save's answer and the status line. why: UNTOLD (it can't
  // tell what changed), an error's message, or nothing.
  const UNTOLD = Symbol("untold");
  function notSaved(p, reason, why) {
    const work = workOf(p);
    const text = why === UNTOLD
      ? t("Your {work} could not be saved, as the viewer can't tell what changed there", { work })
      : why
        ? t("Your {work} could not be saved ({error})", { work, error: why })
        : t("Your {work} could not be saved", { work });
    return { part: p.name, reason, text };
  }
  // Of `list`, the parts that can't say what changed -> [{part, error}]
  const unknownOf = (list) => list.map((part) => ({ part, error: changedOf(part).error })).filter(({ error }) => error);

  function skippedOf(p) {
    if (changedOf(p).error) return [notSaved(p, "unknown", UNTOLD)];
    if (typeof p.skipped !== "function") return [];
    try {
      return (p.skipped() || []).map((s) => ({ ...s, part: p.name }));
    } catch (error) {
      return [];
    }
  }

  // What the user's own objects in the study say they replace: Map(sop -> [the sops that name it]).
  function replacedIn(metadata, user) {
    const O = objectsApi();
    return metadata && user && O && typeof O.replacedOwn === "function" ? O.replacedOwn(metadata, user) : new Map();
  }

  // What the parts of their own files are given (measurement-part.js, key-image-part.js, report-part.js).
  const host = {
    ctx: () => ctx,
    objectsApi,
    measurementSave,
    keyImagesApi,
    currentMetadata,
    markerJson,
    recordsJson,
    replacedIn,
    inForce,
    savedAtOf,
    newestOf,
    laterSent,
    keyOf: (r) => kiKey(r),
    can: (capability) => can(capability),
    // Not beside a host's own report, unless it says so (config.measurementReport): a measurement would be in two.
    writesMeasurementReport() {
      if (!can("sr")) return false;
      const { viewerConfig, DcmnormViewer } = DV;
      const said = viewerConfig && viewerConfig.measurementReport ? viewerConfig.measurementReport() : undefined;
      return typeof said === "boolean" ? said : !(DcmnormViewer && DcmnormViewer.can("reporting"));
    },
    mustBuildAgain: (sop) => mustBuildAgain(sop),
    withHidden: (sops, each) => withHidden(sops, each),
    sentSet: (user, set) => sentSet(user, set),
    scheduleDraft: () => scheduleDraft(),
    changed: () => partChanged(),
    touched() {
      scheduleDraft(true);
      notify();
    },
    notify: () => notify(),
    say: (text) => setStatus(ctx, text),
    discardHeld: (names) => discardHeld(names),
    kiOverText: (n) => kiOverText(n),
  };

  // "201 key images, more than 200: ..." when the list is over the KOS limit, else "".
  function kiOverText(n) {
    const KI = keyImagesApi();
    if (KI && typeof KI.overText === "function") return KI.overText(n);
    return n > 200 ? t("{n} key images, more than 200: remove {over} to save them (a save is refused until there are at most 200)", { n, over: n - 200 }) : "";
  }
  const kiOverNow = () => {
    const KI = parts.has("keyImages") ? keyImagesApi() : null;
    return KI ? kiOverText(KI.items().length) : "";
  };

  const reportPart = (view) => ReportPart.create(host, view);

  function register(part) {
    if (!part || typeof part.name !== "string" || !part.name) throw new TypeError("a save part needs a name");
    for (const fn of ["dirty", "build", "draft", "restore"]) {
      if (typeof part[fn] !== "function") throw new TypeError(`save part ${part.name} needs ${fn}()`);
    }
    parts.set(part.name, part);
    // The restored draft (the current user's own) reaches a part registered later too.
    if (ctx && ctx.draft && !ctx.restored.has(part.name)) {
      if (ctx.draft.parts[part.name] !== undefined) restorePart(part);
      else restoreGone(part);
    }
    // And so does what of it is on its way, and what the study has.
    if (ctx) for (const item of sentOf(ctx, ctx.me, [part.name])) tellSent(part, item);
    if (ctx && ctx.started) {
      hydrateParts([part], false);
      tellSeveral(ctx);
    }
    return part;
  }

  function restorePart(p) {
    ctx.restored.add(p.name);
    try {
      p.restore(ctx.draft.parts[p.name], {
        clean: Array.isArray(ctx.draft.clean) && ctx.draft.clean.includes(p.name),
        gone: (ctx.draft.gone || {})[p.name] || {},
      });
    } catch (error) {
      if (root.console) root.console.warn(`[save] the ${p.name} draft could not be restored:`, error);
    }
  }

  // ---- drafts ----

  // Both: a draft written that can never be read back would take work off the page for good.
  // config.allow.save: without it nothing goes to the sink, drafts neither; what is on screen stays.
  const offered = () => !DV.viewerConfig || DV.viewerConfig.allowed("save");
  // Asked again right before anything goes to the sink: the host may take saving away while a save waits for the name, the
  // study or the image. -> whether it has, with the status line saying so.
  const SWITCHED_OFF = "saving was switched off";
  // The viewer's own reasons for a failed object are kept, and given to the host, in English: shown in the language.
  function shownReason(text) {
    switch (text) {
      case "saving was switched off": return t("saving was switched off");
      case "storing registrations was switched off": return t("storing registrations was switched off");
      case "the viewer was closed before it was sent": return t("the viewer was closed before it was sent");
      case "the viewer was closed before it was known whether it arrived": return t("the viewer was closed before it was known whether it arrived");
      case "the sink didn't say what became of it": return t("the sink didn't say what became of it");
      case "this viewer has nowhere to save to": return t("this viewer has nowhere to save to");
      case "it could not be stored": return t("it could not be stored");
      case "the study is not loaded yet": return t("the study is not loaded yet");
      case "error": return t("error");
      default: return text;
    }
  }
  const allowed = (what) => !DV.viewerConfig || DV.viewerConfig.allowed(what.key);
  function stopped(c, what) {
    if (offered() && (!what || allowed(what))) return false;
    setStatus(c, t("Not saved: {why}", { why: shownReason(offered() ? what.off : SWITCHED_OFF) }));
    return true;
  }
  const REGISTRATIONS = { key: "registrationStore", off: "storing registrations was switched off" };
  const switchedOff = (list) => list.map((o) => ({ sopInstanceUid: o && o.sopInstanceUid, error: SWITCHED_OFF, kind: o && o.kind }));
  const canDraft = (c) => offered() && !!(c && c.sink && typeof c.sink.saveDraft === "function" && typeof c.sink.loadDraft === "function");
  // A draft that is there after the page and the study are left: not of a sink whose drafts go with the page
  // (draftsOutlivePage: false, the memory drafts of persistence "none"). Work only in such a draft is lost by leaving.
  const keepsDraft = (c) => canDraft(c) && c.sink.draftsOutlivePage !== false;

  function draftProblem(c, error, clearing) {
    const code = error && error.code;
    const onWay = ctx === c ? sentOf(c, c.me).filter(Outbox.onItsWay).length : 0;
    clearing = clearing && !onWay;
    if (code === "DV_DRAFTS_UNAVAILABLE") {
      // Clearing after a save, or storage that was never there: nothing the user can act on beyond saving.
      if (!clearing && !c.unavailableShown) {
        c.unavailableShown = true;
        setStatus(c, t("Drafts are unavailable in this browser; save to keep your work"));
      }
      return;
    }
    if (clearing) return;
    c.lastError = { kind: "draft", error };
    if (code === "DV_DRAFT_SEGMENTS") {
      if (!c.segmentsShown) setStatus(c, t("Segments aren't kept as a draft here; save them to the study"));
      c.segmentsShown = true;
      return;
    }
    if (code === "DV_DRAFT_NEWER") {
      if (!c.newerShown) setStatus(c, t("A newer version of the viewer kept unsaved work of this study: it is left as it is, and unsaved work isn't kept as a draft here; save it to the study"));
      c.newerShown = true;
      return;
    }
    if (onWay && !hasSavable(null)) {
      setStatus(c, tn(
        "Saving {n} object...; no draft can be kept of it ({why}), so keep the viewer open until it is saved",
        "Saving {n} objects...; no draft can be kept of them ({why}), so keep the viewer open until they are saved",
        onWay, { why: draftReason(error) },
      ));
      return;
    }
    if (code === "DV_DRAFT_TOO_LARGE") setStatus(c, t("Unsaved work is too large to keep as a draft; save it to the study"));
    else if (code === "DV_DRAFT_QUOTA") setStatus(c, t("Browser storage is full; unsaved work is not kept as a draft; save it to the study"));
    else if (code === "DV_DRAFT_TIMEOUT") {
      setStatus(c, t("The draft store hasn't answered; unsaved work may not be kept as a draft"));
    }
    else setStatus(c, t("Unsaved work could not be kept as a draft ({error}); save it to the study", { error: msg(error) }));
  }

  // The draft is one per study with every user's work under their own key (the identity key; "" for work made before any
  // name was known): {v: 2, users: {"<key>": {parts, downloaded?}}}. A session reads and writes only its current user's
  // entry, so another user's unsaved work is never restored here, never saved under this user's name and never dropped.
  // A v1 draft ({v: 1, user?, parts, downloaded?}, one per study) reads as its user's entry ("" without a user).
  // A dictionary of user key -> entry without inherited keys: a user named "__proto__" is an entry like any other.
  const dict = () => Object.create(null);

  // 3: with segments or parametric maps in it. A viewer that doesn't know these parts (up to 0.47) would write the draft without them, and leaves one
  // of a later version alone. Without them it is 2, which such a viewer goes on with.
  const DRAFT_VERSION = 3;
  const isDraftVersion = (v) => v === 2 || v === DRAFT_VERSION;
  const hasLaterParts = ({ parts: p }) => ["segmentations", "parametricMaps"].some((name) => isObj(p) && isObj(p[name]) && Array.isArray(p[name].list) && p[name].list.length > 0);

  // What a store gave: one draft, or a list of the stored one and those that were kept beside it (handOver).
  function draftEntries(raw) {
    if (!Array.isArray(raw)) return entriesOf(raw);
    const out = dict();
    raw.forEach((draft, n) => {
      // Of the others' work a draft that was kept beside has only a copy, of an earlier time.
      const own = n && isObj(draft) && Array.isArray(draft.own) ? draft.own : null;
      for (const [key, entry] of Object.entries(entriesOf(draft))) {
        if (own && !own.includes(key)) continue;
        out[key] = out[key] ? joinEntries(out[key], entry) : entry;
      }
    });
    return out;
  }

  function joinEntries(a, b) {
    const items = Outbox.joined(a.outbox || [], b.outbox || []);
    return { ...plain(mergeEntries(a, b)), ...(items.length ? { outbox: items } : {}) };
  }

  function entriesOf(raw) {
    const out = dict();
    if (!isObj(raw)) return out;
    // Work that a newer version of the viewer kept, in a form of its own: left as it is (readDraftEntries).
    if (raw.v > DRAFT_VERSION) throw Object.assign(new Error("a newer version of the viewer wrote it"), { code: "DV_DRAFT_NEWER" });
    if (raw.v === 1 && isObj(raw.parts)) {
      out[typeof raw.user === "string" ? raw.user.toLowerCase() : ""] = { parts: raw.parts, ...(raw.downloaded ? { downloaded: true } : {}) };
    } else if (isDraftVersion(raw.v) && isObj(raw.users)) {
      for (const [key, e] of Object.entries(raw.users)) if (isObj(e) && isObj(e.parts)) out[key] = e;
      // A v1 draft an older tab wrote for a user with an entry here (drafts.js `legacy`): merged into it, not dropped.
      const old = raw.legacy;
      if (isObj(old) && old.v === 1 && isObj(old.parts)) {
        const key = typeof old.user === "string" ? old.user.toLowerCase() : "";
        const e = { parts: old.parts, ...(old.downloaded ? { downloaded: true } : {}) };
        if (out[key]) {
          out[key] = plain(mergeEntries(out[key], e));
        } else out[key] = e;
      }
    }
    return out;
  }

  // The entries of what the store gave, without what is over.
  function currentEntries(c, raw) {
    const entries = draftEntries(raw);
    for (const key of Object.keys(entries)) {
      entries[key] = Outbox.unexpired(entries[key], Date.now());
      if (entries[key]) continue;
      delete entries[key];
      c.expired = true;
    }
    return entries;
  }

  // The stored draft as the store gives it, kept as what this window knows of it (c.stored).
  async function loadStored(c) {
    const raw = (await c.sink.loadDraft(c.studyUid)) || null;
    c.stored = { raw, text: textOfDraft(raw) };
    return raw;
  }

  // A draft as JSON, or null: a store may give a value that can't be written as that. It is read and written all the same.
  function textOfDraft(draft) {
    try {
      return JSON.stringify(draft) || null;
    } catch (error) {
      return null;
    }
  }

  // One write, on top of `base`: what loadStored() gave for it. A store that has another one by now can refuse it (DV_DRAFT_CHANGED),
  // and the caller reads again.
  async function putDraft(c, draft, base) {
    await c.sink.saveDraft(c.studyUid, draft, { base });
    c.stored = { raw: draft, text: textOfDraft(draft) };
  }
  const CHANGED_TRIES = 5;
  const changedThere = (error) => !!error && error.code === "DV_DRAFT_CHANGED";

  // -> the stored entries, or null when the read failed (not an empty draft: nothing may be written over it then). `read`, if given,
  // gets what they were read from.
  async function readDraftEntries(c, read = {}) {
    if (!c.sink || typeof c.sink.loadDraft !== "function") return dict();
    try {
      read.raw = await loadStored(c);
      return currentEntries(c, read.raw);
    } catch (error) {
      c.lastDraftReadError = error;
      if (error && error.code === "DV_DRAFT_NEWER") c.newerDraft = true;
      return null;
    }
  }

  // The current user's draft as it stands now: {key, entry} (entry null when no part has dirt, nothing was
  // downloaded, and nothing that a draft had was deleted).
  // entry.changedAt: when the work last changed (ms).
  // stale: the parts whose draft could not be made (dirty() or draft() threw): a write keeps their last stored copy.
  function draftSnapshot(c) {
    const out = {};
    const gone = {};
    const stale = [];
    const clean = [];
    let any = false;
    for (const p of parts.values()) {
      if (heldOf(p)) {
        // The fields are another user's: this user's own draft of the part (if any) is kept as it was.
        const own = c.draft && c.draft.parts && c.draft.parts[p.name];
        if (own != null) {
          out[p.name] = own;
          any = true;
        }
        continue;
      }
      const d = dirtyOf(p);
      if (d.error) {
        stale.push(p.name);
        continue;
      }
      // Nothing unsaved, and something of it on its way to the server: kept until that is there (`clean`).
      const waiting = sentOf(c, c.me, [p.name]).length > 0;
      if (!d.savable && !d.unsavable && !c.downloaded && !waiting) continue;
      try {
        out[p.name] = p.draft();
        any = true;
        const own = changedOf(p);
        if (waiting && !own.savable && !own.unsavable) clean.push(p.name);
      } catch (error) {
        stale.push(p.name);
        if (root.console) root.console.warn(`[save] the ${p.name} draft could not be made:`, error);
      }
    }
    // Bytes that a draft only names are stored before it is (flushSnap).
    const flushes = [...parts.values()].filter((p) => typeof p.flush === "function" && out[p.name] !== undefined && !heldOf(p));
    const settled = {};
    for (const p of parts.values()) {
      if (heldOf(p)) {
        const own = c.draft && c.draft.gone && c.draft.gone[p.name];
        if (own) gone[p.name] = own;
        continue;
      }
      if (stale.includes(p.name)) continue;
      const notes = goneOf(p);
      if (nonEmpty(notes)) gone[p.name] = notes;
      settled[p.name] = settledOf(p);
    }
    const kept = Array.isArray(c.previousReport) && c.previousReport.length ? { previousReport: c.previousReport } : {};
    const entry =
      any || c.downloaded || kept.previousReport || nonEmpty(gone)
        ? {
            parts: out,
            changedAt: c.changedAt || 0,
            ...kept,
            ...(nonEmpty(gone) ? { gone } : {}),
            ...(clean.length ? { clean } : {}),
            ...(c.downloaded ? { downloaded: true } : {}),
          }
        : null;
    return { key: c.me || "", entry, stale, settled, flushes, isFlushed: !flushes.length };
  }

  // What isn't in a part to be seen (its deletions and saved versions, record-versions.js notes), and which of its
  // versions are saved.
  function goneOf(p) {
    try {
      return (typeof p.gone === "function" && p.gone()) || {};
    } catch (error) {
      return {};
    }
  }
  function settledOf(p) {
    try {
      return (typeof p.settled === "function" && p.settled()) || [];
    } catch (error) {
      return [];
    }
  }

  // The held parts' work as their owners' entries: owner key -> {name, entry, parts: [part]}.
  function heldEntries(c) {
    const out = new Map();
    if (ctx !== c) return out; // the parts are another study's by now
    for (const p of parts.values()) {
      const hold = heldOf(p);
      // No frozen copy (it could not be made): nothing to write, and the hold stays until its owner is back or Discard.
      if (!hold || !hold.draft) continue;
      // Nor before the bytes that it names are stored (flushHeld): without them the draft has nothing of it.
      if (typeof p.flush === "function" && !hold.isFlushed) continue;
      const part = JSON.parse(JSON.stringify(hold.draft)); // as it was when the hold began
      const h = out.get(hold.key) || { name: hold.name, hold, entry: { parts: {}, changedAt: Date.now() }, parts: [] };
      h.entry.parts[p.name] = part;
      if (nonEmpty(hold.gone)) h.entry.gone = { ...(h.entry.gone || {}), [p.name]: hold.gone };
      h.parts.push(p);
      out.set(hold.key, h);
    }
    return out;
  }

  // The held work is in its owners' drafts: the holds end, the fields show the current user's own work again.
  function heldWritten(c, held) {
    const said = [];
    for (const h of held.values()) {
      const names = [];
      for (const p of h.parts) {
        const hold = heldOf(p);
        if (!hold || hold.key !== h.hold.key) continue;
        endHold(c, p, hold);
        names.push(p.name);
      }
      if (names.length) said.push(heldKept(h.name, names.sort()));
    }
    if (said.length) setStatus(c, said.join("; "));
    heldChanged(c);
  }

  // Writes one snapshot into the study's draft: the entry of its user only (read again first, so what another tab or user
  // wrote is kept). Work made before the name was known ("") is the user's once they are known: that entry goes, whatever
  // else is written. An entry of this user that this session has not read yet is never cleared or replaced: merged.
  // -> true once written; false when the write failed (c.lastDraftError; `quiet`: no status line, the caller says it).
  async function persistDraft(c, snap, opts = {}) {
    const problem = await flushSnap(snap);
    if (ctx === c) await flushHeld();
    const written = await underLock(c, () => persistDraftNow(c, snap, opts));
    if (!problem || !written) return written;
    // The rest of the work is in the draft; not all of the segments are.
    c.lastDraftError = problem;
    if (!opts.quiet) draftProblem(c, problem, false);
    return false;
  }

  // -> why not all bytes that the snapshot names are stored, or null; it names only those that are, then
  async function flushSnap(snap) {
    let problem = null;
    for (const p of snap.flushes || []) {
      const { draft, error } = await p.flush(snap.entry.parts[p.name]);
      snap.entry.parts[p.name] = draft;
      problem = problem || error;
    }
    snap.flushes = [];
    snap.isFlushed = !problem;
    return problem;
  }

  // The same of the held work. What can't be stored stays held; the reader was told so when the hold began.
  async function flushHeld() {
    for (const p of parts.values()) {
      const hold = heldOf(p);
      if (typeof p.flush !== "function" || !hold || !hold.draft || hold.isFlushed) continue;
      hold.isFlushed = !(await p.flush(hold.draft)).error;
    }
  }

  // write() while no other tab of this browser updates the same draft: its read-modify-write and this one never interleave. The
  // wait has a deadline (a write in another tab that never settles), by our own timer, so it holds where AbortSignal.timeout is
  // missing or the lock manager ignores the signal: then the draft is written without the lock, and a lock granted after that
  // writes nothing (one write per draft, never two).
  async function underLock(c, write) {
    const locks = draftLocks(c);
    if (!locks) return write();
    const wait = Number.isFinite(c.deps && c.deps.lockWaitMs) ? c.deps.lockWaitMs : LOCK_WAIT_MS;
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    let state = "waiting"; // -> "locked" (the callback runs) or "unlocked" (given up: written without the lock)
    return new Promise((resolve, reject) => {
      let timer = null;
      const giveUp = () => {
        if (state !== "waiting") return;
        state = "unlocked";
        if (timer !== null) clearTimeout(timer);
        if (abort) abort.abort();
        write().then(resolve, reject);
      };
      timer = setTimeout(giveUp, wait);
      let request;
      try {
        request = locks.request(`dv-draft-v2:${c.studyUid}`, { mode: "exclusive", ...(abort ? { signal: abort.signal } : {}) }, () => {
          if (state !== "waiting") return undefined; // given up already: that write was made
          state = "locked";
          clearTimeout(timer);
          return write();
        });
      } catch (error) {
        giveUp(); // refused outright
        return;
      }
      Promise.resolve(request).then(
        (result) => {
          if (state === "locked") resolve(result);
        },
        (error) => {
          if (state === "locked") reject(error);
          else giveUp(); // refused (an opaque origin, say) or aborted: written as without Web Locks
        },
      );
    });
  }

  const LOCK_WAIT_MS = 10000;

  // The browser's Web Locks (deps.locks for tests; null: none), or null where there are none: no lock then.
  function draftLocks(c) {
    const d = (c && c.deps) || {};
    if (d.locks === null) return null;
    const locks = d.locks || (root.navigator && root.navigator.locks);
    return locks && typeof locks.request === "function" ? locks : null;
  }

  // `heard`: sop -> what putOutboxes gave in an earlier try of this write, which doesn't give it again.
  async function persistDraftNow(c, snap, { quiet = false, heard = new Map() } = {}, tries = 1) {
    const read = {};
    const entries = await readDraftEntries(c, read);
    if (!entries) {
      // The stored draft could not be read: writing would replace every other user's entry. The work stays in memory.
      const error = c.newerDraft
        ? c.lastDraftReadError
        : Object.assign(new Error(`the stored draft could not be read (${msg(c.lastDraftReadError)})`), {
            code: "DV_DRAFT_READ",
          });
      c.lastDraftError = error;
      if (!quiet) draftProblem(c, error, !hasWork(snap.entry));
      return false;
    }
    // Closed before the stored draft could be read: merged into it.
    if (c.entriesUnread && ctx !== c) c.entriesUnread = false;
    const outboxes = outboxesOf(entries);
    if (c.entriesUnread) {
      // The first read that works since the one at open failed. The current user's own entry is brought into the
      // session once, as the open would have done, and replaced from then on (merging it into every write would bring
      // back what they removed or saved since). The other entries were never read here: merged into, never replaced.
      c.entriesUnread = false;
      if (c.me && entries[c.me] && !c.restoring) {
        takeOutbox(c, entries[c.me], c.me);
        const brought = adoptEntry(c, entries[c.me], c.me);
        adoptSent(c);
        reviewSent(c);
        if (c.started) bringNewer([]);
        const said = broughtText(brought);
        const over = kiOverNow();
        if (said || over)
          setStatus(c, [said && t("Your earlier unsaved work was brought in: {what}", { what: said }), over].filter(Boolean).join("; "));
        if (snap.key === c.me) snap = draftSnapshot(c);
      }
    }
    const { own, held, elsewhere } = putSnapshot(c, snap, entries, outboxes, c.out);
    for (const item of elsewhere) heard.set(item.sop, item);
    if (ctx === c && !offered()) {
      // Switched off while the stored draft was read: the work stays in memory, and is written when it is on again.
      c.lastDraftError = new Error(SWITCHED_OFF);
      return false;
    }
    const news = [...c.out.values()].map((item) => [item, item.news]);
    try {
      await saveEntries(c, entries, read.raw);
      for (const [item, said] of news) if (item.news === said && c.inDraft.has(item.sop)) item.news = null;
      if (heard.size && ctx === c) heardElsewhere(c, [...heard.values()]);
      // Only once written: a failed write leaves the unnamed entry to be moved (and removed) by the next one.
      c.draftKey = snap.key;
      // The base is this tab's own content: a stale part's carried-over copy may hold another tab's work, so that part
      // keeps the base it had (none: none), never the copy.
      const prior = c.ownBase.get(snap.key);
      let base = own ? JSON.parse(JSON.stringify(own)) : null;
      for (const n of snap.stale || []) {
        if (!base || !base.parts || base.parts[n] === undefined) continue;
        const was = prior && isObj(prior.parts) ? prior.parts[n] : undefined;
        if (was === undefined) delete base.parts[n];
        else base.parts[n] = JSON.parse(JSON.stringify(was));
      }
      if (base) c.ownBase.set(snap.key, base);
      else c.ownBase.delete(snap.key);
      if (c.lastError && c.lastError.kind === "draft") c.lastError = null;
      for (const p of ctx === c ? parts.values() : []) if (typeof p.written === "function") p.written(entries);
      if (held.size && ctx === c) heldWritten(c, held);
      if (ctx === c && snap.key === c.me && !c.saving && !c.restoring) meetDraft(c, entries[snap.key]);
      return true;
    } catch (error) {
      // Another window wrote since the read: read and merged again.
      if (changedThere(error) && tries < CHANGED_TRIES) return persistDraftNow(c, snap, { quiet, heard }, tries + 1);
      c.lastDraftError = error;
      if (!quiet) draftProblem(c, error, !hasWork(snap.entry));
      return false;
    }
  }

  const outboxesOf = (entries) =>
    new Map(Object.entries(entries).map(([user, e]) => [user, Array.isArray(e.outbox) ? e.outbox.filter(isObj) : []]));

  // The snapshot into the stored entries (`entries`, changed here), with what is held for others and what is on its way (`items`). ->
  // {own: this tab's own content of the entry, held (heldEntries), elsewhere (putOutboxes)}
  function putSnapshot(c, snap, entries, outboxes, items) {
    const before = entries[snap.key];
    // This tab's own content of the entry: the snapshot, plus the last stored copy of a part whose draft could not be
    // made (older, but theirs) instead of that part leaving the entry.
    let own = snap.entry;
    for (const n of snap.stale || []) {
      if (!before || !isObj(before.parts) || before.parts[n] === undefined) continue;
      own = own ? { ...own, parts: { ...own.parts } } : { parts: {}, changedAt: entryTime(before) };
      if (own.parts[n] === undefined) own.parts[n] = before.parts[n];
    }
    // Work made before the name was known is the user's: what is left of that entry, another window's too, moves into
    // theirs.
    const moves = c.draftKey === "" && snap.key !== "" && !!entries[""];
    const there = moves ? (before ? plain(mergeEntries(before, entries[""])) : entries[""]) : before;
    if (there) {
      // What another window has there is kept, by what each version was made from; what this one has saved, or deleted,
      // is done with.
      const base = c.ownBase.get(moves && !before ? "" : snap.key) || null;
      const merged = plain(mergeEntries(own || { parts: {}, changedAt: 0 }, there, { settled: snap.settled, base }));
      if (hasWork(merged) || nonEmpty(merged.gone)) entries[snap.key] = merged;
      else delete entries[snap.key];
    } else if (own) entries[snap.key] = own;
    else delete entries[snap.key];
    if (moves) delete entries[""];
    // Work held for another user (their draft could not be written when the user changed) goes into their own entry now.
    const held = heldEntries(c);
    for (const [owner, h] of held) {
      entries[owner] = entries[owner] ? plain(mergeEntries(h.entry, entries[owner])) : h.entry;
    }
    return { own, held, elsewhere: putOutboxes(c, entries, outboxes, items) };
  }

  // Another window's later work, in the user's entry of the draft (`entry`; null: none): where this window's is what
  // that was made from, it is taken over, so that no save of this one brings back what was changed or deleted there. ->
  // whether the study has something that isn't on this page yet
  function meetDraft(c, entry) {
    const said = { changed: 0, deleted: 0 };
    let reload = false;
    const e = entry || {};
    for (const p of parts.values()) {
      if (typeof p.meet !== "function" || heldOf(p)) continue;
      c.restoring = true;
      try {
        const took = p.meet((e.parts || {})[p.name], (e.gone || {})[p.name] || {}, e.previousReport);
        for (const name of Object.keys(said)) said[name] += took[name];
        reload = reload || !!took.reload;
      } catch (error) {
        if (root.console)
          root.console.warn(`[save] the ${p.name} part could not take another window's changes:`, error);
      } finally {
        c.restoring = false;
      }
    }
    if (said.changed || said.deleted) {
      const what = [said.changed && tn("{n} changed", "{n} changed", said.changed), said.deleted && tn("{n} deleted", "{n} deleted", said.deleted)]
        .filter(Boolean)
        .reduce((a, b) => t("{a} and {b}", { a, b }));
      setStatus(c, t("Unsaved work as another window of yours left it: {what} there", { what }));
      scheduleDraft();
    }
    if (reload && !c.saving) showStudyAgain(c);
    return reload;
  }

  // The study's metadata read again, as another window has saved to it. (Once at a time; a host that never lists it
  // isn't asked on and on.)
  async function showStudyAgain(c) {
    if (c.readingAgain || !c.studyStore || typeof c.studyStore.reloadStudyMetadata !== "function") return;
    c.readingAgain = true;
    try {
      await unlessClosed(c, c.studyStore.reloadStudyMetadata(c.studyUid));
      if (ctx !== c) return;
      const O = objectsApi();
      if (O && typeof O.forgetScan === "function") O.forgetScan(currentMetadata());
      if (c.started) hydrateParts([...parts.values()], false);
    } catch (error) {
      if (root.console) root.console.warn("[save] the study could not be read again:", error);
    } finally {
      c.readingAgain = false;
    }
  }

  // Before a save: what other windows have written since this one last looked. A save builds on that, and reads the
  // study again when one of them saved something that isn't on this page.
  async function meetBeforeSave(c) {
    if (!canDraft(c) || c.newerDraft || c.entriesUnread) return;
    const entries = await inTime(c, readDraftEntries(c), LATE);
    if (entries === LATE || !entries || ctx !== c) return;
    if (meetDraft(c, entries[c.me])) await showStudyAgain(c);
  }

  // Why a draft write failed, for a status line.
  function draftReason(error) {
    const code = error && error.code;
    if (code === "DV_DRAFT_QUOTA") return t("browser storage is full");
    if (code === "DV_DRAFT_TOO_LARGE") return t("it is too large");
    if (code === "DV_DRAFT_SEGMENTS") return t("the draft store takes no segments");
    if (code === "DV_DRAFTS_UNAVAILABLE") return /UID/.test(msg(error)) ? t("this study's UID makes no draft key") : t("browser storage is blocked");
    if (code === "DV_DRAFT_READ") return t("the stored draft could not be read");
    if (code === "DV_DRAFT_NEWER") return t("a newer version of the viewer keeps this study's draft");
    return shownReason(msg(error));
  }

  // Draft writes run one after another (each reads the stored draft before writing it).
  // -> Promise<boolean>: whether this snapshot was written.
  function queueDraft(c, snap, opts) {
    const upTo = c.asked;
    const write = async () => {
      const written = await persistDraft(c, snap, opts);
      if (written) c.written = Math.max(c.written, upTo);
      return written;
    };
    c.writing += 1;
    c.draftChain = c.draftChain.then(write).catch((error) => {
      if (root.console) root.console.warn("[save] the draft could not be written:", error);
      c.lastDraftError = error;
      return false;
    }).finally(() => { c.writing -= 1; });
    return c.draftChain;
  }

  const DRAFT_WAIT_MS = 5000;
  const LATE = Symbol("late");
  const unreadText = () => t("The study's draft can't be read yet, as the draft store doesn't answer: unsaved work of an earlier session is shown once it does");

  // What `promise`, of the draft store, gives; `late` once it has taken DRAFT_WAIT_MS, or when the study is closed. A store that has
  // left something unanswered isn't waited for again until it has answered: no save hangs on it, nor waits more than once.
  async function inTime(c, promise, late) {
    const wait = c.unanswered.size ? 0 : Number.isFinite(c.deps.draftWaitMs) ? c.deps.draftWaitMs : DRAFT_WAIT_MS;
    let timer = null;
    const over = new Promise((resolve) => { timer = setTimeout(() => resolve(LATE), wait); });
    const closed = c.closed.then(() => LATE);
    const got = await Promise.race([promise, over, closed]);
    clearTimeout(timer);
    if (got !== LATE) return got;
    c.unanswered.add(promise);
    const answered = () => c.unanswered.delete(promise);
    promise.then((kept) => {
      answered();
      if (kept) dropCopyNote(c);
    }, answered);
    return late;
  }

  // The stored entries, or null: unread (readDraftEntries), or not read yet. In that case they are brought in by a write, as soon as the
  // store answers (persistDraftNow).
  async function readInTime(c) {
    const reading = readDraftEntries(c);
    const entries = await inTime(c, reading, LATE);
    if (entries !== LATE) return entries;
    c.entriesUnread = true;
    reading.then((read) => {
      if (c.status === unreadText()) setStatus(c, "");
      if (read && ctx === c && canDraft(c)) writeDraft(c);
    });
    return null;
  }

  // That no copy is kept on this computer, while the draft store doesn't answer, for the end of a status line; or "".
  function noCopyNote(c) {
    if (!canDraft(c) || !c.unanswered.size) return "";
    return `; ${unsettled(c).length || hasSavable(null) ? noCopyOpen() : noCopy()}`;
  }

  // The store has answered after all: the line doesn't say so any longer.
  function dropCopyNote(c) {
    if (ctx !== c || c.unanswered.size) return;
    if (c.doneLine) return; // the line of the save that runs is made when it is shown
    const said = [noCopyOpen(), noCopy()].map((text) => `; ${text}`).find((text) => c.status.includes(text));
    if (!said) return;
    const failed = c.status === c.failedLine;
    setStatus(c, c.status.replace(said, ""), c.waits);
    if (failed) c.failedLine = c.status;
  }
  const noCopy = () => t("no copy is kept on this computer, as the draft store doesn't answer");
  const noCopyOpen = () => t("no copy is kept on this computer, as the draft store doesn't answer: keep the viewer open until it is saved");

  // ---- as the page goes ----

  // A write reads the stored draft first and waits for a lock, and a page that goes has no time for either. What isn't written by then
  // is handed to the sink in the same turn, on top of what this window knows of the stored draft (c.stored), which goes with it: the
  // sink replaces that one only, and keeps this one beside any other, for loadDraft to give both (draftEntries). A sink says with
  // lastDraftMaxBytes that it can.

  // Whether something was changed that no draft is known to have.
  const pending = (c) => c.asked > c.written;

  // -> {draft, base} for the sink, or null: the sink can't take it, or can't take one of that size
  function lastDraft(c, snap) {
    const most = Number(c.sink.lastDraftMaxBytes);
    if (!(most > 0) || !canDraft(c) || c.newerDraft) return null;
    const known = c.stored && c.stored.text ? c.stored : null;
    const entries = currentEntries(c, known && JSON.parse(known.text));
    const items = new Map();
    for (const [sop, item] of c.out) {
      Outbox.toDraft(item); // its bytes as text are kept with it
      items.set(sop, { ...item }); // a copy: merging notes in it what a write would have done
    }
    const { held } = putSnapshot(c, snap, entries, outboxesOf(entries), items);
    const draft = draftOf(entries);
    const own = [...new Set([snap.key, ...held.keys(), ...[...items.values()].map((item) => item.user)])];
    const last = { draft: draft && { ...draft, own }, base: known ? known.raw : undefined };
    return new TextEncoder().encode(JSON.stringify(last.draft)).length <= most ? last : null;
  }

  function handOver(c, snap) {
    if (c.handed === c.asked) return;
    try {
      const last = lastDraft(c, snap);
      if (!last || (!last.draft && !last.base)) return;
      const mark = (c.handed = c.asked);
      const failed = () => { if (c.handed === mark) c.handed = -1; };
      Promise.resolve(c.sink.saveDraft(c.studyUid, last.draft, { base: last.base, last: true })).catch(failed);
    } catch (error) {
      c.handed = -1;
      if (root.console) root.console.warn("[save] the last draft could not be handed over:", error);
    }
  }

  const closing = new Map(); // the closed studies whose last write isn't through, or has failed -> the snapshot it has
  let leaving = false; // in the turn of beforeunload, and from pagehide on
  let offPage = null;

  function watchPage(win) {
    if (offPage || !win || typeof win.addEventListener !== "function") return;
    const going = () => {
      leaving = true;
      setTimeout(() => { leaving = false; }, 0); // the reader may stay
    };
    const gone = () => {
      leaving = true;
      if (ctx) lastWords(ctx);
      for (const [c, snap] of closing) handOver(c, snap);
    };
    const back = () => { leaving = false; };
    const on = [["beforeunload", going], ["pagehide", gone], ["pageshow", back]];
    for (const [name, fn] of on) win.addEventListener(name, fn, { capture: true });
    offPage = () => {
      for (const [name, fn] of on) win.removeEventListener(name, fn, { capture: true });
      offPage = null;
      leaving = false;
    };
  }

  function lastWords(c) {
    if (pending(c) && canDraft(c) && !c.restoring) handOver(c, draftSnapshot(c));
  }

  // Whether leaving now, with no time to wait for anything, loses work: what unsavedText({onlyLost: true}) has, and a change that no
  // draft is known to have and that can't be handed over either.
  function wouldLose() {
    const c = ctx;
    const gap = (one, snap) => changes(one, snap) && (!snap.isFlushed || !lastDraft(one, snap));
    if (keptNowhere().length || unsavedText({ onlyLost: true })) return true;
    if (c && c.everOffered && pending(c) && canDraft(c) && gap(c, draftSnapshot(c))) return true;
    return [...closing].some(([one, snap]) => gap(one, snap));
  }

  // The reader's own marks that no save and no draft keeps: without a sink (no session here) every one. With one, a slide's are
  // saved (a slide SR) and drafted as any other. -> [record]
  function keptNowhere() {
    const c = ctx;
    if (c) return [];
    const studyStore = DV.studyStore;
    const studyUid = typeof DV.getStudyUid === "function" ? DV.getStudyUid() : null;
    if (!studyUid || !studyStore || typeof studyStore.getMeasurementStore !== "function") return [];
    const store = studyStore.getMeasurementStore();
    return store ? store.list({ studyUid }).filter((r) => !r.readOnly) : [];
  }

  // Whether the stored draft is another one without `snap`: it has work, or a deletion, or the stored one still has what is gone.
  function changes(c, snap) {
    if (hasWork(snap.entry) || (snap.entry && nonEmpty(snap.entry.gone))) return true;
    const there = c.stored && c.stored.text ? draftEntries(JSON.parse(c.stored.text))[snap.key] : null;
    return hasWork(there);
  }

  // What was changed so far is written now, without its pause, and what couldn't be written is tried again, also of studies closed
  // meanwhile. Over once each write is, however long it waits for another window's lock or for the store. -> Promise<boolean>: all of
  // it is stored or in a draft
  async function drafted() {
    const c = ctx;
    if (c && canDraft(c) && (c.draftTimer || (pending(c) && !c.writing))) writeDraft(c);
    for (const [one, snap] of closing) if (!one.writing) writeLast(one, snap);
    const all = [...(c ? [c] : []), ...closing.keys()].map((one) => ({ one, upTo: one.asked, chain: one.draftChain }));
    const none = (!!c && !keepsDraft(c) && !!unsavedText()) || keptNowhere().length > 0;
    await Promise.all(all.map(({ chain }) => chain));
    return !none && all.every(({ one, upTo }) => one.written >= upTo);
  }

  // Writes the current user's draft now: every part with dirt, or none (their entry removed) when no part has any.
  function writeDraft(c = ctx, opts) {
    if (!canDraft(c)) return Promise.resolve();
    if (c.draftTimer) {
      cancel(c.draftTimer);
      c.draftTimer = null;
    }
    c.asked += 1;
    return queueDraft(c, draftSnapshot(c), opts);
  }

  // Before the study is left: a draft that waits for its pause, or is being written, is written and waited for, so
  // that whether a draft keeps the work is known; a change that came meanwhile is written too, within the same `ms`.
  // A store that doesn't answer by then is said to have not answered (its write may still come). -> Promise, never
  // rejected.
  const KEEP_DRAFT_MS = 5000;
  async function keepDraft({ ms = KEEP_DRAFT_MS } = {}) {
    const c = ctx;
    if (!canDraft(c) || !c.offered) return;
    if (leaving) lastWords(c);
    let timer = null;
    const late = new Promise((resolve) => {
      timer = later(() => resolve("late"), ms);
    });
    try {
      let writing = c.draftTimer ? writeDraft(c) : c.draftChain;
      for (;;) {
        const at = c.changedAt;
        const got = await Promise.race([Promise.resolve(writing).catch(() => false), late]);
        if (ctx !== c) return;
        if (got === "late") {
          const silent = new Error(`the draft store did not answer within ${Math.round(ms / 1000)} s`);
          draftProblem(c, Object.assign(silent, { code: "DV_DRAFT_TIMEOUT" }));
          return;
        }
        if (got === false || (!c.draftTimer && c.changedAt === at)) return;
        writing = writeDraft(c); // changed while it was written
      }
    } finally {
      cancel(timer);
    }
  }

  // `touched`: the user changed their work (not a sync with what is stored): the session's work is the newer from now.
  function scheduleDraft(touched) {
    const c = ctx;
    if (c && touched && !c.restoring) {
      c.changedAt = Date.now();
      editCount += 1;
    }
    if (!canDraft(c) || c.restoring) return;
    c.asked += 1;
    if (c.draftTimer) cancel(c.draftTimer);
    c.draftTimer = later(() => {
      if (ctx !== c) return;
      c.draftTimer = null;
      writeDraft();
    }, c.debounceMs);
  }

  // ---- hydration ----

  function hydrateParts(list, first) {
    for (const p of list) {
      if (typeof p.hydrate !== "function" || heldOf(p)) continue; // a held part is synced when its hold ends
      try {
        p.hydrate(currentMetadata(), { first });
      } catch (error) {
        if (root.console) root.console.warn(`[save] the ${p.name} part could not be hydrated:`, error);
      }
    }
  }

  // After a draft came in while the study is open: its untouched copies (`clean`) give way to newer work in the study at once, and
  // not at its next change: a save may follow.
  const FOLLOW = ["measurements", "keyImages"]; // their drafts needn't have what is saved
  const bringNewer = (clean) =>
    hydrateParts(
      [...parts.values()].filter((p) => clean.includes(p.name) || FOLLOW.includes(p.name)),
      false,
    );

  async function hydrate(c, first) {
    if (ctx !== c) return;
    if (!first) {
      // An identity that resolved late (a host's, or a name given since): claim before hydrating.
      const key = await currentUserKey(c);
      if (ctx !== c) return;
      await becomeUser(c, key);
      if (ctx !== c) return;
    }
    hydrateParts([...parts.values()], first);
    const MS = measurementSave();
    if (!MS || typeof MS.hydrate !== "function") return;
    MS.hydrate({
      me: c.me,
      // The records this hydrate added are in: the user may have become known meanwhile, so theirs are claimed now.
      onDone() {
        if (ctx !== c) return;
        const claimed = c.me && typeof MS.claimOwn === "function" ? MS.claimOwn(c.me) : [];
        if (claimed.length && parts.has("measurements")) hydrateParts([parts.get("measurements")], false);
        reviewSent(c);
        tellSeveral(c);
        notify();
      },
    });
    const e = entry();
    Promise.resolve(e && e.loadPromise)
      .then(() => {
        if (ctx !== c) return undefined;
        // A draft kept after a download (an earlier session): once the downloaded files are part of the study, nothing is
        // left to keep. Not in the session that downloaded them: there they were only added to this page's source.
        if (c.downloaded && !c.downloadedHere && ![...parts.values()].some((p) => {
          const d = dirtyOf(p);
          return d.savable || d.unsavable;
        })) {
          c.downloaded = false;
          notify(); // the "Downloaded" note goes
          return finishDraft(c);
        }
        return undefined;
      })
      .catch(() => {});
  }

  async function start(c) {
    const read = await readInTime(c);
    // Unread at open: the first write that can read brings the user's own entry in (once) and merges into the others.
    c.entriesUnread = !read;
    const entries = read || dict();
    if (ctx !== c) return;
    if (c.newerDraft) draftProblem(c, c.lastDraftReadError, false);
    else if (c.unanswered.size) setStatus(c, unreadText());
    const me = await currentUserKey(c);
    if (ctx !== c) return;
    // The work made before any name was known ("", and a v1 draft without a user) is restored; then the current user's
    // own entry is merged into it (becomeUser). Every other user's entry stays as it is, unread.
    c.draftKey = entries[""] ? "" : null;
    if (entries[""]) {
      c.ownBase.set("", copyOf(entries[""]));
      takeOutbox(c, entries[""], me);
      c.draft = { ...entries[""], user: me };
      c.changedAt = entryTime(entries[""]);
      c.previousReport = Array.isArray(entries[""].previousReport) ? entries[""].previousReport : [];
      c.downloaded = !!entries[""].downloaded;
      c.restoring = true;
      try {
        for (const p of parts.values()) {
          if (c.draft.parts[p.name] !== undefined) restorePart(p);
          else restoreGone(p);
        }
      } finally {
        c.restoring = false;
      }
    }
    await becomeUser(c, me);
    for (const p of parts.values()) if (typeof p.loaded === "function") await inTime(c, p.loaded());
    if (ctx !== c) return;
    const metadata = await whenLoaded(c);
    if (ctx !== c || !metadata) return;
    // Before the stored work is read: what an earlier session sent is in the study from here on.
    if (!c.me) adoptSent(c);
    await checkSent(c);
    if (ctx !== c) return;
    c.started = true;
    tellDraft(c); // what was said of other users' objects meanwhile
    await hydrate(c, true);
    if (ctx !== c) return;
    if (failedSent(c).length) sayFailed(c);
    else if (c.sayOnceLoaded && (hasSavable(null) || kiOverNow())) setStatus(c, c.sayOnceLoaded);
    const waiting = sentOf(c, c.me).filter(Outbox.onItsWay).length;
    if (waiting && !c.status) setStatus(c, tn("Saving {n} object...", "Saving {n} objects...", waiting), true);
    c.sayOnceLoaded = "";
    reviewSent(c);
    c.openLine = c.status;
    tellSeveral(c);
    if (c.expired && canDraft(c)) writeDraft(c, { quiet: true });
    if (!c.watching && sentOf(c, c.me).some((item) => item.unseen && Outbox.onItsWay(item))) watchDraft(c);
  }

  // "two" ... "six", else the number.
  function countText(n) {
    switch (n) {
      case 2: return t("two");
      case 3: return t("three");
      case 4: return t("four");
      case 5: return t("five");
      case 6: return t("six");
      default: return String(n);
    }
  }
  const capital = (text) => `${text[0].toUpperCase()}${text.slice(1)}`;

  // Several saves of one kind are in force, as none of them knew of the other: said once. `after`: what the line says already stays.
  function tellSeveral(c, after = false) {
    if (ctx !== c || c.saving || c.openLine === null || !c.me || !currentMetadata()) return;
    const said = [];
    const news = (keys) => {
      const left = keys.filter((key) => !c.toldSeveral.has(key));
      for (const key of keys) c.toldSeveral.add(key);
      return left.length;
    };
    // text(n, count): the line for n saves, count the number in words.
    const tell = (several, text) => {
      if (several.n > 1 && news(several.sops)) said.push(text(several.n, countText(several.n)));
    };
    const partOf = (name) =>
      parts.has(name) && typeof parts.get(name).several === "function" && !heldOf(parts.get(name))
        ? parts.get(name)
        : null;
    const [kp, rp, mp] = ["keyImages", "report", "measurements"].map(partOf);
    if (kp)
      tell(kp.several(), (n, count) =>
        n === 2
          ? t("Two saves of your key images are in the study: the newest is shown, and the next save replaces both")
          : t("{count} saves of your key images are in the study: the newest is shown, and the next save replaces them all", { count: capital(count) }),
      );
    if (rp)
      tell(rp.several(), (n, count) =>
        n === 2
          ? t("Two saves of your report are in the study: the newest is shown, and the Report tab has both to choose from")
          : t("{count} saves of your report are in the study: the newest is shown, and the Report tab has them all to choose from", { count: capital(count) }),
      );
    const regs = new Map();
    for (const o of objectsApi().ownInForce(currentMetadata(), c.me, "reg:")) regs.set(o.set, [...(regs.get(o.set) || []), o.sop]);
    for (const sops of regs.values()) {
      for (const sop of sops) c.regSeen.add(sop);
      tell({ n: sops.length, sops }, (n, count) =>
        n === 2
          ? t("Two saves of a registration are in the study: the newest is shown, and the next one saved of that pair replaces both")
          : t("{count} saves of a registration are in the study: the newest is shown, and the next one saved of that pair replaces them all", { count: capital(count) }),
      );
    }
    if (mp)
      tell(mp.several(), (n, count) =>
        t("Measurements of {count} saves are shown together; some may be older: delete what no longer holds, then save", { count }),
      );
    if (!said.length) return;
    const keep = !!c.status && (after || c.status === c.failedLine || c.status === c.openLine);
    const failed = !!c.status && c.status === c.failedLine;
    setStatus(c, [...(keep ? [c.status] : []), ...said].join("; "), keep && c.waits);
    if (failed) c.failedLine = c.status;
  }

  // ---- storing ----

  // The studies of `objects` ({studyUid}) whose metadata this page has: the open one, and another that an image went to.
  function studiesOf(c, objects) {
    if (!c.studyStore || typeof c.studyStore.reloadStudyMetadata !== "function") return [];
    const uids = [...new Set(objects.map((o) => o.studyUid || c.studyUid))];
    return uids.filter((uid) => uid === c.studyUid || c.studyStore.getEntry(uid));
  }

  // Adds what was stored to its study and re-reads that one's metadata. -> a note for the status line, or "". Once the
  // study is closed its source answers no more (session-source.js): the save ends then, not waiting for it.
  async function joinStudy(c, stored) {
    let note = "";
    const src = c.source;
    if (src && typeof src.can === "function" && src.can("addObjects") && typeof src.addObjects === "function") {
      try {
        const r = await unlessClosed(c, src.addObjects(stored));
        // A stored object the source files under another study or patient is never shown with this one: say so.
        const elsewhere = r && Array.isArray(r.skipped) ? r.skipped.filter((s) => s && s.reason === "other_study").length : 0;
        if (elsewhere) {
          note = `; ${tn(
            "{n} object not shown in this study (the source files it under another study or patient)",
            "{n} objects not shown in this study (the source files it under another study or patient)",
            elsewhere,
          )}`;
        } else if (r && Array.isArray(r.failed) && r.failed.length) note = `; ${t("not all are shown in the study yet")}`;
      } catch (error) {
        note = `; ${t("not shown in the study yet")}`;
      }
    }
    try {
      for (const uid of studiesOf(c, stored)) await unlessClosed(c, c.studyStore.reloadStudyMetadata(uid));
    } catch (error) {
      note = `; ${t("not shown in the study yet")}`;
    }
    return note;
  }

  function describe(c, { stored, queued = [], failed, skipped }, verb) {
    const out = [];
    if (stored.length) {
      out.push(verb === "Downloaded"
        ? tn("Downloaded {n} object", "Downloaded {n} objects", stored.length)
        : tn("Saved {n} object", "Saved {n} objects", stored.length));
    }
    if (queued.length) out.push(tn("Saving {n} object...", "Saving {n} objects...", queued.length));
    const byPart = new Map();
    for (const s of skipped.filter((x) => !x.text)) {
      const name = s.part || "measurements";
      if (!byPart.has(name)) byPart.set(name, []);
      byPart.get(name).push(s);
    }
    for (const [name, list] of byPart) {
      const reasons = [...new Set(list.map((s) => skipText(s.reason)))];
      out.push(partNotSaved(name, list.length, orList(reasons)));
    }
    if (failed.length) {
      const errors = [...new Set(failed.map((f) => shownReason(String(f.error || "error"))))].join(", ");
      out.push(tn("{n} failed ({errors})", "{n} failed ({errors})", failed.length, { errors }));
    }
    out.push(...skipped.filter((s) => s.text).map((s) => s.text));
    return out.length ? out.join("; ") : t("Nothing to save");
  }

  const verbOf = (sink) => (sink && sink.kind === "download" ? "Downloaded" : "Saved");

  // Encodes builder outputs. -> {encoded: StoredObject[], failed: [{sopInstanceUid, error, kind}]}
  function encodeAll(list) {
    const encoded = [];
    const failed = [];
    for (const o of list || []) {
      try {
        encoded.push(objectsApi().encodeObject(o));
      } catch (error) {
        failed.push({ sopInstanceUid: o && o.sopInstanceUid, error: msg(error), kind: o && o.kind });
      }
    }
    return { encoded, failed };
  }

  function supersedesOf(list) {
    const out = [];
    for (const o of list) {
      const m = markerJson(o);
      for (const sop of (m && Array.isArray(m.supersedes) ? m.supersedes : [])) if (!out.includes(sop)) out.push(sop);
    }
    return out;
  }

  // sink.store, which never rejects; a sink that does anyway fails every object. -> {stored, queued, failed, kept: stored and
  // queued}: only what was given, each in one of them. A status that came before the answer counts: "stored" is the last word.
  // What is sent is in the outbox and in the draft before store() is called (not for a download, which is done when it answers), and
  // the answer is noted there, also when the study was closed meanwhile.
  // handlers: the parts' (runSave); sameSave: a later call of the same save (the sink reuses the permission answer the first call
  // had); what: what else the host may switch off meanwhile (stopped).
  async function storeThrough(c, sink, objects, supersedes, { sameSave = false, handlers = [], what } = {}) {
    const given = new Map(objects.map((o) => [o.sopInstanceUid, o.kind]));
    for (const sop of given.keys()) {
      c.sending.add(sop);
      c.early.delete(sop);
    }
    const keep = sink.kind !== "download";
    const fresh = keep ? putSent(c, objects, handlers, supersedes) : new Set();
    if (keep) await draftFirst(c);
    let res = null;
    const off = ctx === c && (!offered() || (what && !allowed(what)));
    if (keep && (ctx !== c || off)) {
      const error = off ? (offered() ? what.off : SWITCHED_OFF) : "the viewer was closed before it was sent";
      res = { stored: [], failed: objects.map((o) => ({ sopInstanceUid: o.sopInstanceUid, error })) };
    } else {
      for (const sop of given.keys()) storing.add(sop);
      try {
        // The bytes are the viewer's: a sink may give its copy away (a transfer to a worker empties it).
        const copies = objects.map((o) => ({ ...o, bytes: o.bytes.slice() }));
        res = await sink.store(copies, { supersedes, ...(sameSave ? { sameSave } : {}) });
      } catch (error) {
        res = { stored: [], failed: objects.map((o) => ({ sopInstanceUid: o.sopInstanceUid, error: msg(error) })) };
      }
      for (const sop of given.keys()) storing.delete(sop);
    }
    for (const sop of given.keys()) {
      c.sending.delete(sop);
      if (c.out.has(sop)) c.out.get(sop).raise = false;
    }
    const listed = (list) => (Array.isArray(list) ? list : []).filter((sop) => given.has(sop));
    const arrived = (sop) => (c.early.get(sop) || {}).state === "stored";
    const refused = (Array.isArray(res && res.failed) ? res.failed : []).filter((f) => f && !arrived(f.sopInstanceUid));
    const failed = refused.map((f) => ({ sopInstanceUid: f.sopInstanceUid, error: String(f.error || "error"), kind: given.get(f.sopInstanceUid) }));
    const not = new Set(failed.map((f) => f.sopInstanceUid));
    const queued = listed(res && res.queued).filter((sop) => !not.has(sop) && !arrived(sop));
    for (const sop of queued) not.add(sop);
    const stored = [...new Set([...listed(res && res.stored), ...[...given.keys()].filter(arrived)])].filter((sop) => !not.has(sop));
    for (const sop of stored) c.early.delete(sop);
    // One that the sink named nowhere isn't taken for kept.
    for (const sop of given.keys()) if (!not.has(sop) && !stored.includes(sop)) failed.push({ sopInstanceUid: sop, error: "the sink didn't say what became of it", kind: given.get(sop) });
    const out = { stored, queued, failed, kept: [...stored, ...queued] };
    if (ctx === c) noteSent(c, objects, out, fresh, supersedes);
    else noteClosed(c, objects, out, fresh);
    return out;
  }

  // The SOP Instance UIDs that a store() of this page has and hasn't answered for, of a closed study too.
  const storing = new Set();

  // The draft with what is about to be sent, before it is: a page that goes meanwhile loses nothing. A draft that can't be written,
  // or takes too long, doesn't stop the save (see looseNote, noCopyNote, draftProblem).
  async function draftFirst(c) {
    if (canDraft(c)) await inTime(c, writeDraft(c, { quiet: true }));
  }

  function setLastFailed(c, next) {
    const { picture } = c.lastFailed || {};
    if (picture && !(next && next.picture === picture)) picture.end();
    c.lastFailed = next;
  }

  // Whether the picture is not to be stored any more; said, with the reason. True when the viewer closed meanwhile.
  async function isOutdated(c, picture) {
    const why = await unlessClosed(c, picture.outdated());
    if (ctx !== c) return true;
    if (why) setStatus(c, t("Not saved: {why}", { why }));
    return !!why;
  }

  // After a store: the error, the download fallback and what "Download instead" re-runs.
  function noteFailures(c, encoded, failed, supersedes, handlers, picture = null) {
    const failedSops = new Set(failed.map((f) => f.sopInstanceUid));
    const again = encoded.filter((o) => failedSops.has(o.sopInstanceUid));
    setLastFailed(c, again.length ? { objects: again, supersedes, handlers, picture } : null);
    c.downloadFallback = again.length > 0 && !!c.sink && c.sink.kind === "directory";
    if (failed.length) c.lastError = { kind: failed[0].kind || "unknown", error: failed[0].error };
  }

  // Hands each part what of its objects was stored.
  function tellParts(handlers, stored, failed) {
    const storedSet = new Set(stored);
    for (const h of handlers) {
      if (typeof h.onStored !== "function") continue;
      const mine = new Set(h.sops);
      try {
        h.onStored({ stored: h.sops.filter((s) => storedSet.has(s)), failed: failed.filter((f) => mine.has(f.sopInstanceUid)) });
      } catch (error) {
        if (root.console) root.console.error(`[save] ${h.name} could not take the stored result:`, error);
      }
    }
  }

  // ---- on its way to the server ----
  //
  // What a sink is given counts as unsaved until it has answered; what it queued (safe on this computer, not at the server yet)
  // counts as saved. Both are kept here until they are known to have arrived: c.out, SOP Instance UID -> item (study-outbox.js).
  // In the session in which it was sent, an object settles by sink.onStatus, or without that by the storage listing it; or when a
  // newer object of the user's that supersedes it was stored or queued. Of an earlier session:
  //   - queued, and listed by the storage: shown as stored. Without onStatus that settles it. With onStatus a "failed" may still
  //     come, so its bytes stay, until "stored", a newer object, or LISTED_MS have passed.
  //   - "failed": no list settles it. Save sends it again, or the reader gives it up (discardFailed).
  //   - "sending": nobody knows whether it arrived. Listed, it did; else it is unsaved work.
  // Two tabs, or two computers that share a draft, may know different things of it: which is the newer is told by the number of the
  // sending and by who said it, never by a clock (Outbox.beats).
  // One that fails is unsaved work again: Save sends the same object, with the same SOP Instance UID, so that nothing is there twice
  // if it did arrive. Where a change made since has to be saved anyway, the new object stands for it: its marker also names what
  // the failed one was to replace (withHidden).
  // The user's changes since are in the parts, and nothing here touches them. The draft has the items per user (`outbox`),
  // with the parts as they were sent (`clean`: those without a change of their own).

  const EARLY_MAX = 5000; // a host tells each new listener all it knows

  const sentOf = (c, user, only) => [...c.out.values()].filter((item) => item.user === user && (!only || only.includes(item.part)));
  // What of the current user's failed after it was sent (of the parts `only`; none: all, the one-off objects too).
  const failedSent = (c, only) => sentOf(c, c.me, only).filter((item) => item.state === "failed");
  // One whose bytes are gone: its part builds it again from what the study has.
  const mustBuildAgain = (sop) => {
    const item = ctx && ctx.out.get(sop);
    return !!item && item.state === "failed" && !item.object;
  };

  // How many unsaved changes a failed one is: its measurements that are as they were sent (an edited one is a change already).
  function failedCount(item) {
    if (!item.object) return 0; // its part says so itself
    if (item.part !== "measurements" || !item.ids.length) return 1;
    const own = new Map(measurementSave().ownRecords().map((r) => [String(r.id), r]));
    return item.ids.filter((id) => own.has(id) && own.get(id).gsps === item.sop).length;
  }

  const withHidden = (sops, each) => Outbox.withHidden(ctx && ctx.out, sops, each);
  // What of `user` isn't settled yet of a marker set.
  const sentSet = (user, set) => [...ctx.out.values()].filter((item) => item.user === user && item.marker.set === set);
  // host: it is the host's word (or the sink's refusal), which counts whatever a draft says of the same or a later sending.
  const say = (item, word, host) =>
    Object.assign(item, { state: word.state, error: word.error || "", at: Date.now(), listedAt: 0, unsure: !!word.unsure, again: false, news: host ? {} : null });
  // Of this session's items: what the reader is still told something of.
  const unsettled = (c) => [...c.out.values()].filter((item) => item.state === "failed" || Outbox.onItsWay(item));

  // What is given to the sink, as items. One that was sent before stays as it is until the answer, but it is another sending of it.
  // -> the new ones' SOPs
  function putSent(c, objects, handlers, supersedes) {
    const fresh = new Set();
    for (const object of objects) {
      const sop = object.sopInstanceUid;
      const before = c.out.get(sop);
      if (before) {
        before.sent = before.n = before.n + 1;
        Object.assign(before, { again: before.state === "failed", news: null, raise: true });
        continue;
      }
      fresh.add(sop);
      c.dropped.delete(sop);
      const marker = markerJson(object) || {};
      const handler = handlers.find((h) => h.sops.includes(sop));
      c.out.set(sop, {
        sop, study: object.studyUid || c.studyUid, series: object.seriesUid, kind: object.kind, part: handler ? handler.name : null,
        user: marker.user ? String(marker.user).toLowerCase() : c.me, state: "sending", error: "", supersedes: (Array.isArray(marker.supersedes) ? marker.supersedes : supersedes || []).slice(),
        marker, records: recordsJson(object), ids: recordIds(object), kept: (handler && handler.kept && handler.kept[sop]) || null, object,
        n: 1, sent: 1, again: false, news: null, at: Date.now(), listedAt: 0, unsure: false, unseen: false, shown: false,
      });
    }
    return fresh;
  }

  // The sink's answer: what was queued is on its way, what was stored is done, and so is what either of them supersedes. One that was
  // refused at once is unsaved work of its part; one without a part is the status line's to tell (Download instead).
  function noteSent(c, objects, res, fresh, supersedes) {
    const queued = new Set(res.queued);
    const stored = new Set(res.stored);
    const errors = new Map(res.failed.map((f) => [f.sopInstanceUid, f.error]));
    for (const object of objects) {
      const sop = object.sopInstanceUid;
      const item = c.out.get(sop);
      if (errors.has(sop)) {
        if (fresh.has(sop)) drop(c, sop);
        else if (item) say(item, { state: "failed", error: errors.get(sop) }, true);
        continue;
      }
      if (!queued.has(sop) && !stored.has(sop)) continue;
      const marker = markerJson(object) || {};
      for (const old of item ? item.supersedes : Array.isArray(marker.supersedes) ? marker.supersedes : supersedes || []) doneWith(c, old);
      if (stored.has(sop) || !item) {
        doneWith(c, sop);
        continue;
      }
      answered(c, item);
      Object.assign(item, { unseen: false, shown: false });
    }
    sentChanged(c);
  }

  // store() queued it; what was said of it before that counts more, here (early) or where the draft was told (beats).
  function answered(c, item) {
    const early = c.early.get(item.sop);
    c.early.delete(item.sop);
    if (early) say(item, early, true);
    else if (!Outbox.beats(item, { state: "queued", n: item.sent })) say(item, { state: "queued" });
  }

  // The answer to what was sent before the study was closed, for its draft; and for the same study, when it is open again by now.
  function noteClosed(c, objects, res, fresh) {
    const words = new Map();
    const errors = new Map(res.failed.map((f) => [f.sopInstanceUid, f.error]));
    const at = Date.now();
    for (const { sopInstanceUid: sop } of objects) {
      const item = c.out.get(sop);
      if (!item) continue;
      if (errors.has(sop)) {
        // Its part is in the draft as unsaved.
        const word = { state: fresh.has(sop) && item.part ? "gone" : "failed", error: errors.get(sop), at, n: item.sent };
        if (word.state === "gone") drop(c, sop);
        else say(item, word);
        words.set(sop, word);
        continue;
      }
      for (const old of item.supersedes) {
        if (c.out.has(old)) words.set(old, { state: "gone", at });
        doneWith(c, old);
      }
      const early = c.early.get(sop);
      const word = { ...(res.stored.includes(sop) ? { state: "stored" } : early || { state: "queued", n: item.sent }), at };
      if (word.state === "stored") doneWith(c, sop);
      else answered(c, item);
      words.set(sop, word);
    }
    tellDraft(c, words);
    if (!c.out.size && c.offStatus) c.offStatus();
    const now = ctx;
    if (!now || now.studyUid !== c.studyUid) return;
    for (const [sop, word] of words) {
      const item = now.out.get(sop);
      if (!item || now.sending.has(sop) || now.settled.has(sop)) continue;
      if (word.state === "stored") arrived(now, [item]);
      else if (word.state === "gone") doneWith(now, sop);
      else if (!word.n || Outbox.beats(word, item)) {
        say(item, word, !word.n);
        item.n = word.n || item.n;
        if (word.state === "failed") failedNow(now);
      }
    }
    renewLine(now);
    sentChanged(now);
  }

  // Without a word to the reader, and a later one about it counts (drop), or it is settled (doneWith).
  function drop(c, sop) {
    c.out.delete(sop);
    c.dropped.add(sop);
  }

  function doneWith(c, sop) {
    c.out.delete(sop);
    c.early.delete(sop);
    c.settled.add(sop);
  }

  function sentChanged(c) {
    for (const p of parts.values()) {
      if (typeof p.onSent !== "function") continue;
      try {
        p.onSent();
      } catch (error) {
        if (root.console) root.console.warn(`[save] the ${p.name} part could not show what is on its way:`, error);
      }
    }
    if (ctx === c) notify();
  }

  // Failed, the host has no onStatus, and the storage lists it: somebody is wrong, and only the reader can say what to do.
  const contradicted = (c, item) => item.state === "failed" && !c.offStatus && !!item.object && listedThere(c, item);

  // Whether the storage lists it, as far as can be told: one shown from the draft's copy is in the study's list by that, so only a
  // source that says what is the storage's own can say it of that one.
  const listedThere = (c, item) => (!item.shown || (!!c.source && typeof c.source.instanceState === "function")) && atStorage(c, item);

  // What the reader can give up: what has no other way to go than to be stored, and what the storage has anyway.
  const discardable = (c) => failedSent(c).filter((item) => !item.part || contradicted(c, item));

  // The question before that: what is true of them.
  function discardQuestion(c) {
    const items = discardable(c);
    if (!items.length) return "";
    const n = items.length;
    const listed = items.filter((item) => listedThere(c, item)).length;
    const maybe = items.filter((item) => (item.unsure || item.again) && !listedThere(c, item)).length;
    const rest = n - listed - maybe;
    const said = [];
    if (rest) {
      said.push(rest === n
        ? n === 1 ? t("It is not kept anywhere else and can't be brought back.") : t("They are not kept anywhere else and can't be brought back.")
        : tn("{n} of them is not kept anywhere else and can't be brought back.", "{n} of them are not kept anywhere else and can't be brought back.", rest));
    }
    if (maybe) {
      said.push(maybe === n
        ? n === 1
          ? t("It may have arrived at the server: the viewer was closed before that was known. If not, it can't be brought back.")
          : t("They may have arrived at the server: the viewer was closed before that was known. If not, they can't be brought back.")
        : tn(
          "{n} of them may have arrived at the server: the viewer was closed before that was known. If not, it can't be brought back.",
          "{n} of them may have arrived at the server: the viewer was closed before that was known. If not, they can't be brought back.",
          maybe,
        ));
    }
    if (listed) {
      said.push(listed === n
        ? n === 1 ? t("The study's storage lists it; nothing is sent again.") : t("The study's storage lists them; nothing is sent again.")
        : t("The study's storage lists {n} of them.", { n: listed }));
    }
    return tn(
      "Discard the viewer's copy of {n} object that could not be stored? {more}",
      "Discard the viewer's copy of {n} objects that could not be stored? {more}",
      n, { more: said.join(" ") },
    );
  }

  // Gives up the current user's failed objects that can be (the UI asks first). -> how many
  function discardFailed() {
    const c = ctx;
    if (!c || c.saving || c.sending.size) return 0;
    const items = discardable(c);
    if (!items.length) return 0;
    const shown = items.filter((item) => !listedThere(c, item));
    for (const item of items) {
      for (const [set, sop] of [...c.regStored]) if (sop === item.sop) c.regStored.delete(set);
      doneWith(c, item.sop);
    }
    if (shown.length && c.source && typeof c.source.dropObjects === "function") {
      const studyOf = (item) => item.study || c.studyUid;
      for (const uid of new Set(shown.map(studyOf))) c.source.dropObjects(uid, shown.filter((item) => studyOf(item) === uid).map((item) => item.sop));
      // A source that says what changes in its studies says this too.
      if (typeof c.source.studyState !== "function") {
        for (const uid of studiesOf(c, shown.map((item) => ({ studyUid: item.study })))) Promise.resolve(c.studyStore.reloadStudyMetadata(uid)).catch(() => {});
      }
    }
    setStatus(c, tn("Discarded {n} object that could not be stored", "Discarded {n} objects that could not be stored", items.length));
    sentChanged(c);
    writeDraft(c);
    return items.length;
  }

  // "the study of 2024-03-05" while no pane shows this study, else "".
  function elsewhere(c) {
    const shown = ((c.grid && c.grid.controllers) || []).map((p) => p && p.studyEntry && p.studyEntry.studyInstanceUID).filter(Boolean);
    if (!shown.length || shown.includes(c.studyUid)) return "";
    const date = String((currentMetadata() || {}).StudyDate || "");
    if (!date) return t("the study opened first");
    return t("the study of {date}", { date: root.DVDateFormat ? root.DVDateFormat.format(date) : date });
  }

  const reasonsOf = (items) => [...new Set(items.map((item) => item.error || "error"))].map(shownReason).join(", ");

  // What failed after it was sent, for the bar: the current user's.
  function failedText(c) {
    const failed = failedSent(c);
    return failed.length ? t("Not saved: {why}", { why: reasonsOf(failed) }) : "";
  }

  function sayFailed(c) {
    const where = elsewhere(c);
    const said = [];
    const mine = failedSent(c);
    if (mine.length) {
      const there = mine.filter((item) => contradicted(c, item)).length;
      const has = !there
        ? ""
        : there === mine.length
          ? there === 1
            ? t("the study's storage has it all the same: what needn't be saved again can be discarded in the Save menu")
            : t("the study's storage has them all the same: what needn't be saved again can be discarded in the Save menu")
          : t("the study's storage has {n} of them all the same: what needn't be saved again can be discarded in the Save menu", { n: there });
      const unkept = `${has ? `; ${has}` : ""}${looseNote(c, mine) || noCopyNote(c)}`;
      const params = { where, reasons: reasonsOf(mine) };
      const line = where
        ? tn(
          "Not saved ({where}): {n} object could not be stored ({reasons}); use Save to send it again",
          "Not saved ({where}): {n} objects could not be stored ({reasons}); use Save to send them again",
          mine.length, params,
        )
        : tn(
          "Not saved: {n} object could not be stored ({reasons}); use Save to send it again",
          "Not saved: {n} objects could not be stored ({reasons}); use Save to send them again",
          mine.length, params,
        );
      said.push(line + unkept);
    }
    const others = new Map();
    for (const item of c.out.values()) if (item.state === "failed" && item.user !== c.me) others.set(item.user, [...(others.get(item.user) || []), item]);
    for (const [user, items] of others) {
      said.push(othersFailed(where, nameOf(c, user), items.length, reasonsOf(items)));
    }
    if (!said.length) return;
    setStatus(c, said.join("; "));
    c.failedLine = c.status;
  }

  // "Not saved (where): 2 objects of Ana could not be stored (reasons): kept for Ana"
  function othersFailed(where, name, n, reasons) {
    const params = { where, name, reasons };
    if (where && name) {
      return tn(
        "Not saved ({where}): {n} object of {name} could not be stored ({reasons}): kept for {name}",
        "Not saved ({where}): {n} objects of {name} could not be stored ({reasons}): kept for {name}",
        n, params,
      );
    }
    if (where) {
      return tn(
        "Not saved ({where}): {n} object of another user could not be stored ({reasons}): kept for them",
        "Not saved ({where}): {n} objects of another user could not be stored ({reasons}): kept for them",
        n, params,
      );
    }
    if (name) {
      return tn(
        "Not saved: {n} object of {name} could not be stored ({reasons}): kept for {name}",
        "Not saved: {n} objects of {name} could not be stored ({reasons}): kept for {name}",
        n, params,
      );
    }
    return tn(
      "Not saved: {n} object of another user could not be stored ({reasons}): kept for them",
      "Not saved: {n} objects of another user could not be stored ({reasons}): kept for them",
      n, params,
    );
  }

  // The status line still says what failed, or that something is on its way: as it is now.
  function renewLine(c) {
    // While a save runs its own line comes when it is done (as tellSeveral).
    if (ctx !== c || c.saving || !(c.waits || (c.failedLine && c.status === c.failedLine))) return;
    const open = unsettled(c);
    const waiting = open.filter(Outbox.onItsWay).length;
    if (open.length > waiting) sayFailed(c);
    else if (!waiting) sayArrived(c);
    else if (!c.waits) setStatus(c, tn("Saving {n} object...", "Saving {n} objects...", waiting), true);
  }

  // Nothing is on its way or failed any more. What the study only lists may still fail while the sink has a word to say of it:
  // then the line says neither.
  function sayArrived(c) {
    const unsure = !!c.offStatus && [...c.out.values()].some((item) => item.listedAt && item.state !== "stored");
    setStatus(c, unsure ? "" : c.told ? tn("Saved {n} object", "Saved {n} objects", c.told) : t("Your earlier work is saved"));
    c.told = 0;
  }

  // What has no part and the draft has no room for: with the page it is gone.
  function loose(c, items = sentOf(c, c.me)) {
    if (!canDraft(c) || !c.inDraft) return [];
    return items.filter((item) => !item.part && item.object && !c.inDraft.has(item.sop));
  }
  const looseNote = (c, items) => (loose(c, items).length ? `; ${t("too large for the draft, so keep the viewer open until it is saved")}` : "");

  function listenToStatus(c) {
    if (typeof c.sink.onStatus !== "function") return;
    try {
      const off = c.sink.onStatus((said) => {
        try {
          if (ctx === c) onStatus(c, said);
          else if (c.offStatus) onStatusClosed(c, said);
        } catch (error) {
          if (root.console) root.console.error("[save] a status of the sink could not be taken:", error);
        }
      });
      c.offStatus = () => {
        c.offStatus = null;
        if (typeof off === "function") off();
      };
    } catch (error) {
      if (root.console) root.console.warn("[save] the sink's onStatus threw:", error);
    }
  }

  // {sopInstanceUid, state: "stored" | "failed", error?}: it may come before store() has answered, twice, out of order, or for an
  // object of an earlier session or another study.
  function onStatus(c, given) {
    const said = Outbox.statusOf(given);
    if (!said || c.settled.has(said.sop)) return;
    if (said.state === "failed" && c.past.has(said.sop) && !c.out.has(said.sop)) {
      c.out.set(said.sop, c.past.get(said.sop));
      c.dropped.delete(said.sop);
    }
    const item = c.sending.has(said.sop) ? null : c.out.get(said.sop);
    if (!item) {
      sayEarly(c, said);
      if (c.sending.has(said.sop)) return;
      // Perhaps of another user, whose draft is here.
      tellDraft(c, new Map([[said.sop, { ...said, at: Date.now() }]]));
      if (c.started) lookAtEarly(c);
      return;
    }
    if (said.state === "stored") {
      arrived(c, [item]);
      return;
    }
    const known = item.state === "failed" && item.error === said.error;
    say(item, said, true);
    // Said again, it may be of another tab's sending, that the draft has.
    if (known) writeDraft(c);
    else failedNow(c);
  }

  function sayEarly(c, said) {
    if ((c.early.get(said.sop) || {}).state !== "stored") c.early.set(said.sop, said);
    if (c.early.size > EARLY_MAX) c.early.delete(c.early.keys().next().value);
  }

  // At the server: the draft lets go of them, and the status line says so once nothing is on its way or failed.
  function arrived(c, items) {
    for (const item of items) doneWith(c, item.sop);
    c.told += items.length;
    const open = unsettled(c);
    if (!open.length && !c.saving) {
      setStatus(c, tn("Saved {n} object", "Saved {n} objects", c.told));
      c.told = 0;
    } else if (open.length && open.every((item) => item.state === "failed")) sayFailed(c);
    sentChanged(c);
    writeDraft(c);
  }

  function failedNow(c) {
    sayFailed(c);
    sentChanged(c);
    const was = loose(c).length;
    writeDraft(c).then(() => ctx === c && loose(c).length !== was && sayFailed(c));
  }

  // Another tab was told of these, and the draft has it.
  function heardElsewhere(c, items) {
    for (const item of items) if (item.state === "stored") doneWith(c, item.sop);
    if (items.some((item) => item.state === "failed" && item.user === c.me)) sayFailed(c);
    else renewLine(c);
    sentChanged(c);
  }

  // What came from the draft and is on its way, or isn't known to have arrived, may be another tab's to hear of: what that is told is
  // looked for in the draft, less and less often. What is only unknown is looked for for two minutes.
  function watchDraft(c, wait = 500) {
    if (c.watching) cancel(c.watching);
    c.watching = later(async () => {
      c.watching = null;
      const open = () => (ctx === c && canDraft(c) && !c.unanswered.size
        ? sentOf(c, c.me).filter((item) => !c.sending.has(item.sop) && ((item.unsure && wait < 60000) || (item.unseen && Outbox.onItsWay(item))))
        : []);
      if (!open().length) return;
      const entry = ((await readDraftEntries(c)) || dict())[c.me];
      const stored = new Map((entry && Array.isArray(entry.outbox) ? entry.outbox : []).filter(isObj).map((item) => [item.sop, item]));
      const left = open();
      if (left.some((item) => stored.has(item.sop) && Outbox.beats(stored.get(item.sop), item))) await writeDraft(c, { quiet: true }); // it takes them in
      if (open().length) watchDraft(c, Math.min(wait * 2, 60000));
    }, wait);
  }

  // Whether the storage has the object itself: not only the viewer's own copy of it.
  function atStorage(c, item) {
    const src = c.source;
    if (src && typeof src.instanceState === "function") {
      const state = src.instanceState(item.study || c.studyUid, item.sop);
      return !!state && !state.local && state.state !== "removed" && state.state !== "failed";
    }
    // A source that takes the viewer's objects lists those too, so its list says nothing of this session's.
    if (!item.unseen && src && typeof src.can === "function" && src.can("addObjects")) return false;
    const isOther = !!item.study && item.study !== c.studyUid;
    return instanceOf(item.sop, isOther ? (c.studyStore.getEntry(item.study) || {}).metadata : currentMetadata()) !== null;
  }

  function instanceOf(sop, metadata = currentMetadata()) {
    for (const series of (metadata || {}).series || []) for (const inst of series.instances || []) if (inst && inst.SOPInstanceUID === sop) return inst;
    return null;
  }

  // The study, or what the storage says of it, changed: what has arrived is settled.
  function reviewSent(c) {
    if (ctx !== c) return;
    if (c.out.size) {
      const there = [...c.out.values()].filter((item) => item.state === "queued" && item.object && !item.unseen && !c.offStatus && !c.sending.has(item.sop) && atStorage(c, item));
      if (there.length) arrived(c, there);
      if ([...c.out.values()].some((item) => item.unseen)) {
        checkSent(c).catch((error) => {
          if (root.console) root.console.warn("[save] what an earlier session sent could not be looked at:", error);
        });
      }
      buildRecordsAgain(c);
    }
    if (c.early.size) lookAtEarly(c);
  }

  // What an earlier session sent and the draft kept (see "on its way to the server"): looked up in the study's list. One that isn't
  // there is still on its way, as far as anybody has said: once the list is complete it is shown from the draft's copy, and the
  // next Save sends it again too, as a host may have lost it.
  function checkSent(c) {
    if (!c.checking) c.checking = checkSentNow(c).finally(() => { c.checking = null; });
    return c.checking;
  }

  const CLOSED_BEFORE = "the viewer was closed before it was known whether it arrived";

  // What is found out here is no word of anybody's: what another tab was told counts more (Outbox.beats).
  async function checkSentNow(c) {
    const mine = () => [...c.out.values()].filter((item) => item.unseen && item.user === c.me && !c.sending.has(item.sop));
    if (!mine().length || !currentMetadata()) return;
    // An image that went to another study of the patient: that one's list is asked. One that can't be loaded lists nothing.
    const others = new Set(mine().map((item) => item.study).filter((uid) => uid && uid !== c.studyUid));
    for (const uid of others) await unlessClosed(c, c.studyStore.getOrLoadStudy(uid)).catch(() => null);
    if (ctx !== c || !currentMetadata()) return;
    const unseen = mine();
    const replaced = replacedIn(currentMetadata(), c.me);
    const isComplete = (item) => {
      const studyState = c.source && typeof c.source.studyState === "function" ? c.source.studyState(item.study || c.studyUid) : null;
      return !studyState || studyState.listing === "complete";
    };
    const now = Date.now();
    let changed = false;
    let lost = false;
    for (const item of unseen) {
      const known = item.state === "failed" && !item.unsure;
      const listed = listedThere(c, item);
      const complete = isComplete(item);
      if (replaced.has(item.sop) || (listed && !known && (item.state === "stored" || !c.offStatus))) {
        doneWith(c, item.sop);
        changed = true;
      } else if (listed && !known && item.listedAt && now - item.listedAt > Outbox.LISTED_MS) {
        // Out of the draft; a "failed" while the study is still open finds it here.
        c.past.set(item.sop, item);
        drop(c, item.sop);
        changed = true;
      } else if (known || item.state === "stored") continue;
      else if (listed && !item.listedAt) {
        say(item, { state: "queued" });
        item.listedAt = now;
        changed = true;
      } else if (!listed && complete && item.listedAt) {
        item.listedAt = 0;
        changed = true;
      } else if (!listed && complete && item.state === "sending" && !storing.has(item.sop)) {
        say(item, { state: "failed", error: CLOSED_BEFORE, unsure: true });
        changed = true;
        lost = true;
      }
    }
    if (changed) {
      sentChanged(c);
      if (lost) watchDraft(c);
      if (c.started && lost) sayFailed(c);
      else if (c.started && !unsettled(c).length) sayArrived(c);
      else renewLine(c);
      if (canDraft(c)) writeDraft(c);
    }
    const missing = unseen.filter((item) => isComplete(item) && c.out.has(item.sop) && !item.shown && !item.listedAt && item.state !== "stored" && !atStorage(c, item));
    if (!missing.length) return;
    for (const item of missing) item.shown = true;
    const objects = missing.map((item) => item.object).filter(Boolean);
    if (objects.length) await joinStudy(c, objects);
    if (ctx === c) sentChanged(c);
  }

  // Measurements whose object failed and whose bytes are gone are unsaved records again.
  function buildRecordsAgain(c) {
    const gone = new Set(sentOf(c, c.me, ["measurements"]).filter((item) => mustBuildAgain(item.sop)).map((item) => item.sop));
    if (!gone.size) return;
    const MS = measurementSave();
    const own = MS.ownRecords();
    if (own.some((r) => gone.has(r.gsps))) MS.applyStored(Object.fromEntries(own.map((r) => [r.id, gone.has(r.gsps) ? null : r.gsps || null])));
  }

  // Statuses for objects this session didn't send: of an earlier one, when the study has them. The user's own current work is
  // unsaved again; of any other the reader is told. One that is in no study here is another study's: nothing is said of it.
  function lookAtEarly(c) {
    if (c.saving && c.sending.size) return;
    let changed = false;
    for (const [sop, said] of [...c.early]) {
      if (c.sending.has(sop)) continue;
      const inst = instanceOf(sop);
      if (!inst) continue;
      c.early.delete(sop);
      if (said.state === "stored") {
        c.settled.add(sop);
        continue;
      }
      const marker = objectsApi().markerOf(inst);
      const set = String((marker && marker.set) || "");
      const part = marker ? Outbox.partOfSet(set) : null;
      const user = String((marker && marker.user) || "").toLowerCase();
      if (part && !objectsApi().ownInForce(currentMetadata(), user, set).some((o) => o.sop === sop)) continue; // replaced since
      if (!part || marker.empty) {
        setStatus(c, t("Not saved: an object saved earlier could not be stored ({error})", { error: shownReason(said.error) }));
        continue;
      }
      const supersedes = Array.isArray(marker.supersedes) ? marker.supersedes.slice() : [];
      c.out.set(sop, { sop, study: c.studyUid, series: "", kind: set.split(":")[0], part, user, state: "failed", error: said.error, supersedes, marker, records: null, ids: [], kept: null, object: null, n: 1, sent: 1, again: false, news: {}, at: Date.now(), listedAt: 0, unsure: false, unseen: false, shown: false });
      changed = true;
    }
    if (!changed) return;
    buildRecordsAgain(c);
    failedNow(c);
  }

  // ---- what is on its way, in the draft ----

  // The items of a stored entry, into this session. -> how many there are of that user
  function takeOutbox(c, entry, user) {
    for (const given of (entry && Array.isArray(entry.outbox) ? entry.outbox : []).filter(isObj)) {
      const sop = String(given.sop || "");
      if (!sop || c.settled.has(sop)) continue;
      c.taken.add(sop);
      const have = c.out.get(sop);
      if (have) {
        if (!have.object) {
          Outbox.fill(have, given);
          have.unseen = true;
        }
        continue;
      }
      const item = Outbox.fromDraft(given, user, c.studyUid);
      c.out.set(sop, item);
      const said = c.early.get(sop);
      c.early.delete(sop);
      if (said && item.state !== "stored") say(item, said, true);
      if (item.state !== "stored") continue;
      // At the server: its part may have it as unsaved, so it is told of it, until the study lists it.
      c.settled.add(sop);
      if (item.part) Object.assign(item, { object: null, text: undefined });
      else c.out.delete(sop);
    }
    return sentOf(c, user).length;
  }

  // The parts count what the current user sent in an earlier session as stored last, whether or not the study lists it.
  function adoptSent(c) {
    for (const item of sentOf(c, c.me)) {
      if (!item.object && item.state !== "stored") continue;
      if (/^reg:/.test(String(item.marker.set))) c.regStored.set(`${c.me}\n${item.marker.set}`, item.sop);
      if (parts.has(item.part)) tellSent(parts.get(item.part), item);
    }
  }

  function tellSent(p, item) {
    if (typeof p.sent !== "function" || heldOf(p) || (!item.object && item.state !== "stored")) return;
    try {
      p.sent(item);
    } catch (error) {
      if (root.console) root.console.warn(`[save] the ${p.name} part could not take what is on its way:`, error);
    }
  }

  // Every user's items into the entries about to be written: this session's, and what another tab's are in `stored`. -> this session's
  // that another tab was told something newer of
  function putOutboxes(c, entries, stored, items) {
    if (c.draftKey === "" && c.me && stored.has("")) {
      stored.set(c.me, [...stored.get(""), ...(stored.get(c.me) || [])]);
      stored.delete("");
    }
    return Outbox.mergeOutboxes(entries, stored, items, (sop) => c.settled.has(sop) || c.dropped.has(sop));
  }

  const draftOf = (entries) => (Object.keys(entries).length ? { v: Object.values(entries).some(hasLaterParts) ? DRAFT_VERSION : 2, users: entries } : null);

  // The entries written. Without room for everything on its way, this session's images, registrations and host's objects are left out,
  // then all of this session's: the work itself is in the parts, so only what has no part is lost with the page (see loose).
  // `base`: what they were read from (putDraft).
  async function saveEntries(c, entries, base) {
    const put = (list) => putDraft(c, draftOf(list), base);
    const full = (error) => !!error && (error.code === "DV_DRAFT_TOO_LARGE" || error.code === "DV_DRAFT_QUOTA");
    let last = null;
    for (const keeps of [() => true, (item) => !!item.part || !c.out.has(item.sop), (item) => !c.out.has(item.sop)]) {
      const { entries: list, less } = Outbox.cutOutboxes(entries, keeps);
      if (last && !less) continue;
      try {
        await put(list);
        c.inDraft = new Set(Object.values(list).flatMap((entry) => (entry.outbox || []).map((item) => item.sop)));
        return;
      } catch (error) {
        if (!full(error)) throw error;
        last = error;
      }
    }
    throw last;
  }

  // What was said of objects, into the items of the stored draft: those of other users, and this session's after it was closed.
  // words: Map sop -> {state, error, at} (Outbox.applyToDraft). It changes only a draft that is there: one that the host has deleted
  // isn't made again. Held back until this session has read its own user's items, and while saving is switched off.
  function tellDraft(c, words = new Map()) {
    if (typeof c.sink.saveDraft !== "function" || typeof c.sink.loadDraft !== "function") return;
    for (const [sop, word] of words) if ((c.words.get(sop) || {}).state !== "stored" || word.state === "gone") c.words.set(sop, word);
    if (c.telling || !c.words.size || (ctx === c && (!c.started || !offered()))) return;
    c.telling = true;
    const write = async () => {
      c.telling = false;
      if (ctx === c && !offered()) return;
      // While it is open, what it has itself is in its own writes.
      const said = new Map([...c.words].filter(([sop]) => ctx !== c || !c.taken.has(sop)));
      c.words.clear();
      try {
        for (let tries = 1; said.size; tries += 1) {
          const given = await loadStored(c);
          const raw = Array.isArray(given) ? draftOf(draftEntries(given)) : given;
          if (!isObj(raw) || !isDraftVersion(raw.v) || !isObj(raw.users)) return;
          const next = Outbox.applyToDraft(raw, said);
          if (next === undefined) return;
          try {
            await putDraft(c, next, given);
            return;
          } catch (error) {
            if (!changedThere(error) || tries >= CHANGED_TRIES) throw error;
          }
        }
      } catch (error) {
        for (const [sop, word] of said) if (!c.words.has(sop)) c.words.set(sop, word); // with the next one
        throw error;
      }
    };
    c.draftChain = c.draftChain.then(() => underLock(c, write)).catch((error) => {
      if (root.console) root.console.warn("[save] what was said of an object could not be kept in the draft:", error);
    });
  }

  // ---- after the study was closed ----

  // While something of it is on its way, what the sink says goes to the items in the stored draft. It changes only a draft that is
  // there: one that the host has deleted isn't made again.
  function listenClosed(c) {
    if (!c.offStatus) return;
    if (!c.out.size || typeof c.sink.saveDraft !== "function" || typeof c.sink.loadDraft !== "function") c.offStatus();
  }

  function onStatusClosed(c, given) {
    const said = Outbox.statusOf(given);
    if (!said || !c.out.has(said.sop)) return;
    if (c.sending.has(said.sop)) {
      sayEarly(c, said);
      return;
    }
    if (said.state === "stored") {
      doneWith(c, said.sop);
      if (!c.out.size) c.offStatus();
    } else say(c.out.get(said.sop), said, true);
    tellDraft(c, new Map([[said.sop, { ...said, at: Date.now() }]]));
  }

  // A part's own change, when it happens (the report's change time is the edit's, not the draft write's).
  function partChanged() {
    for (const p of parts.values()) {
      if (typeof p.onChanged !== "function") continue;
      try {
        p.onChanged();
      } catch (error) {
        if (root.console) root.console.warn(`[save] the ${p.name} part could not note its change:`, error);
      }
    }
    scheduleDraft(true);
    notify();
  }

  // ---- closing ----

  const totalOf = (dirty) => Object.values(dirty).reduce((n, count) => n + Number(count), 0);

  // What leaving the study would leave unsaved, for the question before it; "" when there is nothing: what is queued is safe. With
  // `onlyLost`: "" too when all of it is kept as a draft.
  function unsavedText({ onlyLost = false } = {}) {
    const c = ctx;
    if (!c || !c.everOffered) return "";
    const st = state();
    const unknown = unknownOf([...parts.values()]);
    const n = totalOf(st.dirty) - unknown.length;
    const lost = !keepsDraft(c) || c.newerDraft || c.unavailableShown || !!(c.lastError && c.lastError.kind === "draft") || c.unanswered.size > 0 || (!!st.dirty.objects && loose(c).length > 0);
    const said = [];
    if (c.saving || c.sending.size) said.push(t("Your work is being saved."));
    else if (n && (lost || !onlyLost)) {
      const error = c.lastError && c.lastError.kind === "draft" ? c.lastError.error : null;
      const why = !lost ? "kept" : error && error.code === "DV_DRAFT_TIMEOUT" ? "late" : canDraft(c) && !keepsDraft(c) ? "page" : "none";
      said.push(unsavedLine(n, why));
    }
    if (unknown.length) {
      const work = unknown.map(({ part }) => workOf(part)).reduce((a, b) => t("{a} and {b}", { a, b }));
      said.push(t("What changed in your {work} can't be worked out: leaving loses it, as it can't be saved or kept as a draft.", { work }));
    }
    const held = heldText([...parts.values()]);
    if (held) said.push(`${held}.`);
    return said.join(" ");
  }

  // "2 changes aren't saved. ..." by what becomes of them: "kept" (a draft keeps them), "late" (the draft store hasn't
  // answered), "page" (kept only while the study is open here), "none".
  function unsavedLine(n, why) {
    if (why === "kept") {
      return tn(
        "{n} change isn't saved. A draft keeps it for the next time the study is opened.",
        "{n} changes aren't saved. A draft keeps them for the next time the study is opened.", n,
      );
    }
    if (why === "late") {
      return tn(
        "{n} change isn't saved. The draft store hasn't answered: leaving may lose it.",
        "{n} changes aren't saved. The draft store hasn't answered: leaving may lose them.", n,
      );
    }
    if (why === "page") {
      return tn(
        "{n} change isn't saved. Leaving loses it: unsaved work is kept only while the study is open on this page.",
        "{n} changes aren't saved. Leaving loses them: unsaved work is kept only while the study is open on this page.", n,
      );
    }
    return tn("{n} change isn't saved. Leaving loses it: no draft can be kept.", "{n} changes aren't saved. Leaving loses them: no draft can be kept.", n);
  }

  async function finishDraft(c) {
    if (ctx !== c || !canDraft(c)) return; // closed meanwhile: the closed study's draft stays
    // What is left (downloaded objects are not in the study's folder: flagged until they are), or the user's entry cleared.
    const said = noCopyNote(c);
    await inTime(c, writeDraft(c));
    if (ctx !== c || said || !noCopyNote(c)) return;
    if (!c.doneLine) setStatus(c, c.status + noCopyNote(c), c.waits);
  }

  async function runSave(c, only) {
    const selected = [...parts.values()].filter((p) => !only || only.includes(p.name));
    const buildable = () => selected.filter((p) => changedOf(p).savable && !withheld(p, only));
    // What isn't sent although it is unsaved, with the reason (the report, until the reader has chosen).
    const waiting = () => selected.filter((p) => changedOf(p).savable && withheld(p, only))
      .map((p) => ({ part: p.name, reason: "withheld", text: withheld(p, only) }));
    let toBuild = buildable();
    const noteUnknown = () => {
      const [first] = unknownOf(selected);
      if (first) c.lastError = { kind: first.part.name, error: first.error };
    };
    const again = () => sentOf(c, c.me, only).filter((item) => item.object && (item.state === "failed" || (item.shown && Outbox.onItsWay(item))));
    // Only another user's held work: refused (never stored as this user's).
    const heldOnly = () => {
      const held = heldText(selected);
      if (!held) return null;
      setStatus(c, t("Not saved: {why}", { why: held }));
      return emptyResult({ cancelled: true });
    };
    // Held work goes on to the identity: the user may be its owner again.
    if (!toBuild.length && !heldText(selected) && !again().length) {
      const result = emptyResult({
        skipped: [...selected.flatMap((p) => (dirtyOf(p).unsavable ? skippedOf(p) : [])), ...waiting()],
      });
      noteUnknown();
      sayDone(c, () => [describe(c, result, verbOf(c.sink)) + noCopyNote(c), false]);
      await finishDraft(c);
      return result;
    }

    let who;
    try {
      who = await identityApi().ensure(c.identity, { doc: root.document });
    } catch (error) {
      if (stopped(c)) return emptyResult({ cancelled: true });
      if (error && error.name === "AbortError") {
        setStatus(c, t("Not saved: no name was given"));
        return emptyResult({ cancelled: true });
      }
      c.lastError = { kind: "identity", error };
      setStatus(c, t("Not saved: {why}", { why: shownReason(msg(error)) }));
      return emptyResult();
    }
    if (ctx !== c) return emptyResult();
    c.names.set(who.key, String(who.name));
    const became = await becomeUser(c, who.key);
    if (ctx !== c) return emptyResult();
    // Naming oneself brought earlier unsaved work in (a merge): nothing is stored by this click, so none of it is stored
    // unseen; the user checks it and saves again.
    if (became.brought) {
      setStatus(c, t("Not saved yet: your earlier unsaved work was brought in ({what}); check it and save again", { what: broughtText(became.brought) }));
      return emptyResult({ cancelled: true });
    }
    await meetBeforeSave(c);
    if (ctx !== c) return emptyResult();
    // A report is written over the newest one in the study: read it first, so that another window's is known (the
    // same text is taken over, another one is shown to choose from).
    if (buildable().some((p) => p.name === "report")) await showStudyAgain(c);
    if (ctx !== c) return emptyResult();
    // The user may have changed (the host's identity), and another window may have: what is there to save, again.
    toBuild = buildable();
    if (!toBuild.length && !again().length) {
      const refused = heldOnly();
      if (refused) return refused;
      const result = emptyResult({ skipped: [...unknownOf(selected).flatMap(({ part }) => skippedOf(part)), ...waiting()] });
      noteUnknown();
      sayDone(c, () => [describe(c, result, verbOf(c.sink)) + noCopyNote(c), false]);
      await finishDraft(c);
      return result;
    }

    let metadata;
    try {
      await objectsReady(c);
      const e = entry();
      if (e && e.loadPromise) await unlessClosed(c, e.loadPromise);
      metadata = currentMetadata();
      if (!metadata) throw new Error("the study is not loaded yet");
    } catch (error) {
      c.lastError = { kind: "objects", error };
      setStatus(c, t("Not saved: {why}", { why: shownReason(msg(error)) }));
      return emptyResult();
    }
    // The user changed while this save waited (the host's identity, picked up by a metadata change): the fields are
    // theirs now, so nothing is built under the name this save started with.
    if (ctx !== c) return emptyResult();
    if (c.me !== who.key) {
      setStatus(c, t("Not saved: the user changed while saving; save again"));
      return emptyResult({ cancelled: true });
    }
    // From here to the sink nothing is waited for.
    if (stopped(c)) return emptyResult({ cancelled: true });

    const now = new Date();
    // can: whether the sink takes a kind of object; a part leaves out what it doesn't. A download takes all, and says none.
    const build = { facts: factsOf(metadata), metadata, user: who.key, by: who.name, now, saveId: newSaveId(now), can };
    toBuild = buildable();
    const skipped = [
      ...selected.filter((p) => !toBuild.includes(p) && dirtyOf(p).unsavable).flatMap(skippedOf),
      ...waiting(),
    ];
    const handlers = [];
    let encoded = [];
    const failed = [];
    let buildError = null;
    for (const p of toBuild) {
      let b;
      try {
        b = p.build(build) || {};
      } catch (error) {
        buildError = buildError || { kind: p.name, error };
        skipped.push(notSaved(p, "error", msg(error)));
        continue;
      }
      for (const s of b.skipped || []) skipped.push({ ...s, part: p.name });
      const enc = encodeAll(b.objects);
      encoded.push(...enc.encoded);
      failed.push(...enc.failed);
      handlers.push({ name: p.name, onStored: b.onStored, more: b.more, kept: b.kept, sops: (b.objects || []).map((o) => o.sopInstanceUid) });
    }

    // A sink that stores all or nothing (a download) gets everything in one call: the deferred groups are built from what
    // encoded (a group that failed to encode keeps the spanning old object current), before that one call.
    const oneStore = c.sink.kind === "download";
    if (oneStore) {
      const ok = new Set(encoded.map((o) => o.sopInstanceUid));
      for (const h of handlers) {
        if (typeof h.more !== "function") continue;
        let objs = [];
        try {
          objs = h.more(ok) || [];
        } catch (error) {
          buildError = buildError || { kind: h.name, error };
          continue;
        }
        const enc = encodeAll(objs);
        encoded.push(...enc.encoded);
        failed.push(...enc.failed);
        h.sops.push(...objs.map((o) => o.sopInstanceUid));
      }
    }
    let supersedes = supersedesOf(encoded);
    // What failed after it was sent goes again as it is, unless an object of this save stands for it (and what it replaced).
    const replaced = new Set([...supersedes, ...again().flatMap((item) => item.supersedes)]);
    const resent = again().filter((item) => !replaced.has(item.sop));
    encoded = [...resent.map((item) => item.object), ...encoded];
    supersedes = [...new Set([...supersedes, ...resent.flatMap((item) => item.supersedes)])];
    const res = encoded.length ? await storeThrough(c, c.sink, encoded, supersedes, { handlers }) : { stored: [], queued: [], failed: [], kept: [] };
    // A second call for what a part builds from the first one's result (handler.more: measurement-save's deferred groups),
    // only when the first stored something: else there is nothing for it to wait on (a refused permission, a full disk)
    // and its records stay unsaved, as the others.
    const moreEncoded = [];
    // Nothing stored: the deferred groups wait, built only if Download instead takes this save (see downloadInstead).
    const first = res.kept.some((sop) => handlers.some((h) => h.sops.includes(sop)));
    if (!first && !oneStore) for (const h of handlers) if (typeof h.more === "function") h.morePending = true;
    for (const h of first && !oneStore ? handlers : []) {
      if (typeof h.more !== "function") continue;
      let objs = [];
      try {
        objs = h.more(new Set(res.kept)) || [];
      } catch (error) {
        buildError = buildError || { kind: h.name, error };
        continue;
      }
      const enc = encodeAll(objs);
      moreEncoded.push(...enc.encoded);
      failed.push(...enc.failed);
      h.sops.push(...objs.map((o) => o.sopInstanceUid));
    }
    if (moreEncoded.length && ctx === c && !offered()) {
      res.failed.push(...switchedOff(moreEncoded));
      encoded = [...encoded, ...moreEncoded];
    } else if (moreEncoded.length && ctx === c) {
      const moreSupersedes = supersedesOf(moreEncoded);
      const res2 = await storeThrough(c, c.sink, moreEncoded, moreSupersedes, { sameSave: true, handlers });
      for (const name of ["stored", "queued", "failed", "kept"]) res[name].push(...res2[name]);
      encoded = [...encoded, ...moreEncoded]; // a new list: the sink may hold the first call's
      supersedes = [...new Set([...supersedes, ...moreSupersedes])];
    }
    failed.push(...res.failed);
    const queued = res.queued.length ? { queued: res.queued } : {};
    if (ctx !== c) return { stored: res.stored, ...queued, failed, skipped }; // closed meanwhile: nothing more to tell
    if (res.stored.length && c.sink.kind === "download") c.downloaded = c.downloadedHere = true;
    tellParts(handlers, res.kept, failed);
    if (res.queued.length) writeDraft(c, { quiet: true }); // now, not after what follows
    const storedSet = new Set(res.kept);
    const storedObjects = encoded.filter((o) => storedSet.has(o.sopInstanceUid));
    const note = storedObjects.length ? await joinStudy(c, storedObjects) : "";
    if (ctx !== c) return { stored: res.stored, ...queued, failed, skipped };

    c.lastError = null;
    noteFailures(c, encoded, failed, supersedes, handlers);
    if (!failed.length) noteUnknown();
    if (!failed.length && buildError) c.lastError = buildError;
    const result = { stored: res.stored, ...queued, failed, skipped };
    const unbuilt = buildError && !skipped.some((x) => x.part === buildError.kind && x.reason === "error")
      ? `; ${t("{kind} could not be built ({error})", { kind: buildError.kind, error: msg(buildError.error) })}`
      : "";
    sayDone(c, () => {
      const asItIs = sinceAnswered(c, res.queued, result);
      return [describe(c, asItIs, verbOf(c.sink)) + note + (looseNote(c) || noCopyNote(c)) + unbuilt, asItIs.queued.length > 0];
    });
    if (hasFailed(c, res.queued)) sayFailed(c);
    await finishDraft(c);
    return result;
  }

  // What store() queued may have arrived or failed while the objects joined the study. -> `result` as it is now
  function sinceAnswered(c, sops, result) {
    const arrivedNow = sops.filter((sop) => !c.out.has(sop));
    const queued = sops.filter((sop) => c.out.has(sop) && c.out.get(sop).state !== "failed");
    c.told = unsettled(c).length ? Math.max(0, c.told - arrivedNow.length) : 0;
    return { ...result, stored: [...result.stored, ...arrivedNow], queued };
  }
  const hasFailed = (c, sops) => sops.some((sop) => c.out.has(sop) && c.out.get(sop).state === "failed");

  // Why a save (of the parts `only`; none: all) leaves this part's unsaved work where it is, or "".
  function withheld(p, only) {
    try {
      return (typeof p.withheld === "function" && p.withheld(only)) || "";
    } catch (error) {
      return "";
    }
  }
  // Whether another save would find something to do.
  const canSaveMore = (only) => (!only && failedSent(ctx).some((item) => item.object))
    || [...parts.values()].some((p) => (!only || only.includes(p.name)) && dirtyOf(p).savable && !withheld(p, only));

  function hasSavable(only) {
    if (ctx && !only && failedSent(ctx).some((item) => item.object)) return true;
    for (const p of parts.values()) if ((!only || only.includes(p.name)) && dirtyOf(p).savable) return true;
    return false;
  }

  // Every save path ends through settle(c): it clears `saving` and wakes whenIdle() callers (a name change confirmed while
  // a save ran waits there, so records are never released under a save that is storing them).
  function settle(c) {
    c.saving = false;
    if (c.doneLine) setStatus(c, ...c.doneLine());
    else if (c.waits) renewLine(c); // it was not renewed while the save ran
    tellSeveral(c, true);
    for (const wake of c.idleWaiters.splice(0)) wake();
  }

  async function whenIdle(c) {
    while (c.saving && ctx === c) await new Promise((wake) => c.idleWaiters.push(wake));
  }

  // A sink that asks the browser for write permission (DirectorySink) is asked now, synchronously in the click that saves:
  // after the identity, the wasm load and the builds, the user's gesture would have expired. A refusal fails that save's
  // objects ("permission", with Download instead) and is not kept: the next save asks again.
  function askPermission(c) {
    const sink = c && c.sink;
    if (!sink || typeof sink.requestWritePermission !== "function") return;
    try {
      Promise.resolve(sink.requestWritePermission()).catch(() => {});
    } catch (error) {
      /* the store asks again */
    }
  }

  function save(opts = {}) {
    const c = ctx;
    if (!c) return Promise.resolve(emptyResult());
    if (stopped(c)) return Promise.resolve(emptyResult({ cancelled: true }));
    const only = Array.isArray(opts.only) ? opts.only.slice() : null;
    if (hasSavable(only)) askPermission(c);
    if (c.running) {
      // The follow-up covers every waiting request: all parts if any asked for all, else the union of their parts.
      if (!c.follow) {
        c.followOnly = only;
        c.follow = c.running.then((first) => {
          const want = c.followOnly;
          c.follow = null;
          c.followOnly = null;
          return ctx === c && canSaveMore(want) ? save({ only: want }) : first;
        });
      } else if (c.followOnly) {
        c.followOnly = only ? [...new Set([...c.followOnly, ...only])] : null;
      }
      return c.follow;
    }
    c.saving = true;
    notify();
    c.running = runSave(c, only)
      .catch((error) => {
        c.lastError = { kind: "save", error };
        setStatus(c, t("Not saved: {why}", { why: shownReason(msg(error)) }));
        return emptyResult();
      })
      .finally(() => {
        c.running = null;
        settle(c);
        if (ctx === c) notify();
      });
    return c.running;
  }

  // ---- the host's save ----

  const finished = (reason, message, more) =>
    ({ saved: !reason, ...(reason ? { reason, message } : {}), stored: [], queued: [], failed: [], skipped: [], ...(more || {}) });
  const notOpen = (more) => finished("not-open", t("Not saved: the study isn't open"), { ...(more || {}), cancelled: true });

  function finish(studyUid) {
    const c = ctx;
    if (!c) {
      const marks = keptNowhere();
      const error = "this viewer has nowhere to save to";
      const failed = marks.length ? [{ error }] : [];
      return Promise.resolve(marks.length ? finished("unavailable", t("Not saved: {why}", { why: shownReason(error) }), { failed }) : finished());
    }
    if (studyUid && studyUid !== c.studyUid) return Promise.resolve(notOpen());
    c.finishing = c.finishing || finishNow(c);
    return c.finishing;
  }

  async function finishNow(c) {
    const stored = new Set();
    const queued = new Set();
    let last = emptyResult();
    let error = null;
    const all = () => [...parts.values()];
    const left = () => totalOf(state().dirty) > 0 || !!heldText(all());
    const done = () => ({ stored: [...stored], queued: [...queued], failed: last.failed, skipped: last.skipped });
    await c.ready; // what the draft has is the reader's work too
    for (let n = 0; n < 3; n += 1) {
      await whenIdle(c);
      if (ctx !== c) return notOpen(done());
      // The first one also when nothing of it can be stored: it finds out why, and the status line says so.
      if (n ? !canSaveMore(null) : !left()) break;
      const before = c.lastError;
      last = await save();
      for (const sop of last.stored) stored.add(sop);
      for (const sop of last.queued || []) queued.add(sop);
      if (ctx !== c) return notOpen(done());
      error = c.lastError && c.lastError !== before && c.lastError.kind !== "draft" ? c.lastError.error : null;
      if (last.cancelled || last.failed.length || error) break;
    }
    c.finishing = null; // in the turn that decides: a later change is the next call's
    const result = done();
    const no = (reason, more, message = c.status) => {
      const out = finished(reason, message, { ...result, ...(more || {}) });
      out.queued = out.queued.filter((sop) => !out.failed.some((f) => f.sopInstanceUid === sop)); // one or the other
      return out;
    };
    if (!left()) {
      result.failed = []; // what failed is no work of the reader's any more (it was deleted meanwhile)
      if (!result.skipped.length) return finished("", "", result);
      return finished("unsavable", c.status, result);
    }
    const failures = failedSent(c).map(({ sop, error: why }) => ({ sopInstanceUid: sop, error: why || "error" }));
    const failed = [...result.failed, ...failures.filter((f) => !result.failed.some((r) => r.sopInstanceUid === f.sopInstanceUid))];
    if (!failed.length && error) failed.push({ error: msg(error) });
    if (!offered()) return no("unavailable", { failed: failed.length ? failed : [{ error: SWITCHED_OFF }] });
    if (last.cancelled) return no("reader", { cancelled: true });
    if (failed.length) return no("failed", { failed });
    if (heldText(all())) return no("reader", { cancelled: true });
    if (all().some((p) => changedOf(p).savable && withheld(p, null))) return no("reader");
    if (canSaveMore(null)) return no("changed", { cancelled: true }, t("Not saved: the work kept changing while it was saved; save again"));
    return no("unsavable", result.skipped.length ? {} : { skipped: all().filter((p) => dirtyOf(p).unsavable).map((p) => notSaved(p, "unknown", "")) });
  }

  const storeObjects = (objects, { supersedes, picture = null } = {}) => storeOneOffs(objects, supersedes, { picture });

  // what: as storeThrough's. picture: watchPicture()'s, of the picture that is stored: asked right before the sink gets it.
  // where: the study it goes to, for the status line ("": there is only one).
  async function storeOneOffs(objects, supersedes, { what, picture = null, where = "" } = {}) {
    const c = ctx;
    if (!c) return { stored: [], failed: [] };
    const list = Array.from(objects || []);
    if (stopped(c)) return { stored: [], failed: switchedOff(list) };
    try {
      await objectsReady(c);
    } catch (error) {
      const failed = list.map((o) => ({ sopInstanceUid: o && o.sopInstanceUid, error: msg(error), kind: o && o.kind }));
      if (failed.length) {
        c.lastError = { kind: failed[0].kind || "objects", error: failed[0].error };
        setStatus(c, describe(c, { stored: [], failed, skipped: [] }, verbOf(c.sink)));
      }
      return { stored: [], failed };
    }
    if (!list.length) return { stored: [], failed: [] };
    if (stopped(c)) return { stored: [], failed: switchedOff(list) };
    const { encoded, failed } = encodeAll(list);
    const sup = Array.isArray(supersedes) ? supersedes.slice() : supersedesOf(encoded);
    if (picture) {
      if (await isOutdated(c, picture)) return { stored: [], failed: [] };
      if (stopped(c)) return { stored: [], failed: switchedOff(list) };
    }
    const res = encoded.length ? await storeThrough(c, c.sink, encoded, sup, { what }) : { stored: [], queued: [], failed: [], kept: [] };
    failed.push(...res.failed);
    const queued = res.queued.length ? { queued: res.queued } : {};
    if (ctx !== c) return { stored: res.stored, ...queued, failed };
    if (res.stored.length && c.sink.kind === "download") c.downloaded = c.downloadedHere = true;
    if (res.queued.length) writeDraft(c, { quiet: true }); // now, not after what follows
    const storedSet = new Set(res.kept);
    const storedObjects = encoded.filter((o) => storedSet.has(o.sopInstanceUid));
    const note = storedObjects.length ? await joinStudy(c, storedObjects) : "";
    if (ctx !== c) return { stored: res.stored, ...queued, failed };
    c.lastError = null;
    noteFailures(c, encoded, failed, sup, [], picture);
    sayDone(c, () => {
      const now = sinceAnswered(c, res.queued, { stored: res.stored, failed, skipped: [] });
      const isKept = now.stored.length || now.queued.length;
      return [describe(c, now, verbOf(c.sink)) + (where && isKept ? ` (${where})` : "") + note + (looseNote(c) || noCopyNote(c)), now.queued.length > 0];
    });
    if (hasFailed(c, res.queued)) sayFailed(c);
    await finishDraft(c); // the objects themselves are kept until they are at the server
    return { stored: res.stored, ...queued, failed };
  }

  // The shown image of `controller` saved as a Secondary Capture: its rendered pixels (controller.captureRgb) through
  // storeObjects. A one-off: it never supersedes anything and takes no part in the drafts. The Save button's guard applies:
  // nothing starts while a save or another image save runs, and the buttons show it (aria-disabled) until it is done.
  async function saveImage(controller) {
    const c = ctx;
    if (!c || stopped(c) || !can("sc")) return emptyResult();
    if (!controller || typeof controller.captureRgb !== "function") return emptyResult();
    if (c.saving || c.running) {
      setStatus(c, t("The image was not saved: another save is running. Try again when it is done."));
      return emptyResult();
    }
    askPermission(c);
    c.saving = true;
    notify();
    const picture = DV.watchPicture(controller);
    try {
      return await saveImageNow(c, controller, picture);
    } catch (error) {
      c.lastError = { kind: "sc", error };
      setStatus(c, t("Not saved: {why}", { why: shownReason(msg(error)) }));
      return emptyResult();
    } finally {
      if (!c.lastFailed || c.lastFailed.picture !== picture) picture.end(); // "Download instead" asks it again
      settle(c);
      if (ctx === c) notify();
    }
  }

  async function saveImageNow(c, controller, picture) {
    // The picture of now: the pane may be at another image once the name is given and the study is there. With another
    // study or series in it by then (maybe since this one may not be shown any more) nothing is saved.
    const series = () => (typeof controller.shownContent === "function" ? controller.shownContent().series : "");
    const asked = series();
    const target = imageStudyOf(c, controller); // of the click, as the picture
    const shownMetadata = controller.studyEntry && controller.studyEntry.metadata;
    const { label: where = "" } = imageStudies(controller).find((s) => s.studyUid === target) || {};
    const shot = await controller.captureRgb();
    if (ctx !== c) return emptyResult();
    const moved = () => {
      if (series() === asked) return false;
      setStatus(c, t("Not saved: the pane shows something else now"));
      return true;
    };
    if (moved()) return emptyResult();
    if (!shot) {
      setStatus(c, t("Not saved: there is no image to save"));
      return emptyResult();
    }
    let who;
    try {
      who = await identityApi().ensure(c.identity, { doc: root.document });
    } catch (error) {
      if (stopped(c)) return emptyResult({ cancelled: true });
      if (error && error.name === "AbortError") {
        setStatus(c, t("Not saved: no name was given"));
        return emptyResult({ cancelled: true });
      }
      throw error;
    }
    if (ctx !== c) return emptyResult();
    if (stopped(c)) return emptyResult({ cancelled: true });
    await becomeUser(c, who.key);
    if (ctx !== c) return emptyResult();
    await objectsReady(c);
    const metadata = await metadataFor(c, target);
    if (ctx !== c) return emptyResult();
    if (!metadata) throw new Error("the study is not loaded yet");
    if ((await isOutdated(c, picture)) || moved()) return emptyResult();
    const built = objectsApi().buildSecondaryCapture({
      facts: factsOf(metadata, target), metadata, rgb: shot.rgb, width: shot.width, height: shot.height, source: shot.ref || undefined,
      sourceMetadata: shownMetadata || metadata,
      by: who.name, user: who.key, now: new Date(),
    });
    const res = await storeOneOffs([built], [], { picture, where });
    if (res.stored.length) await finishDraft(c); // a download is kept in the draft: the files are not in the study folder yet
    return { stored: res.stored, ...(res.queued ? { queued: res.queued } : {}), failed: res.failed, skipped: [] };
  }

  // The colours of a pane as a presentation state (colour-state.js save; core/objects/colour-state.js `look`): it replaces the one that
  // this user saved before of the same series. -> whether it was saved
  async function storeColours(look) {
    const c = ctx;
    if (!c || stopped(c) || !can("gsps")) return false;
    if (!c.saving) askPermission(c);
    if (c.running) await c.running.catch(() => {});
    if (ctx !== c) return false;
    if (c.saving) {
      setStatus(c, t("Not saved: another save is running. Try again when it is done."));
      return false;
    }
    c.saving = true;
    notify();
    try {
      const { who, metadata } = (await readyFor(c)) || {};
      if (!who) return false;
      const O = objectsApi();
      const set = O.colourSetOf(look.base.series, look.overlay && look.overlay.series);
      const before = O.ownInForce(metadata, who.key, set).filter((o) => o.set === set).map((o) => o.sop);
      const key = `${who.key}\n${set}`;
      const kept = c.coloursStored.get(key); // a host that lists nothing never has it in the study
      const supersedes = withHidden([...before, ...(kept ? [kept] : []), ...sentSet(who.key, set).map((item) => item.sop)]);
      const built = O.buildColourState({ facts: factsOf(metadata), metadata, ...look, by: who.name, user: who.key, supersedes, now: new Date() });
      const res = await storeOneOffs([built], supersedes);
      const isStored = [...res.stored, ...(res.queued || [])].includes(built.sopInstanceUid);
      if (isStored) c.coloursStored.set(key, built.sopInstanceUid);
      return isStored;
    } catch (error) {
      c.lastError = { kind: "gsps", error };
      setStatus(c, t("Not saved: {why}", { why: shownReason(msg(error)) }));
      return false;
    } finally {
      settle(c);
      if (ctx === c) notify();
    }
  }

  // Before a one-off save: the user's name, their objects and the study as it is now. -> {who, metadata}, or null (said why, or
  // another study is open). `what`: as storeThrough's.
  // `named`: called when the name is known, or isn't given.
  async function readyFor(c, what, named = () => {}) {
    let who;
    try {
      who = await identityApi().ensure(c.identity, { doc: root.document });
    } catch (error) {
      if (stopped(c, what)) return null;
      if (error && error.name === "AbortError") {
        setStatus(c, t("Not saved: no name was given"));
        return null;
      }
      throw error;
    } finally {
      named();
    }
    if (ctx !== c) return null;
    await becomeUser(c, who.key);
    if (ctx !== c) return null;
    await objectsReady(c);
    const e = entry();
    if (e && e.loadPromise) await unlessClosed(c, e.loadPromise);
    const metadata = currentMetadata();
    if (ctx !== c) return null;
    if (!metadata) throw new Error("the study is not loaded yet");
    return stopped(c, what) ? null : { who, metadata };
  }

  // A frame pair's registration saved as a REG. A save that runs is waited for; another one-off save running refuses it.
  async function storeRegistration(record, { fixedInstances, movingInstances } = {}) {
    const c = ctx;
    if (!c || stopped(c, REGISTRATIONS) || !can("reg") || !isObj(record)) return false;
    if (!c.saving) askPermission(c);
    if (c.running) await c.running.catch(() => {});
    if (ctx !== c) return false;
    if (c.saving) {
      setStatus(c, t("The registration was not saved: another save is running. Try again when it is done."));
      return false;
    }
    c.saving = true;
    notify();
    try {
      return await storeRegistrationNow(c, record, fixedInstances, movingInstances);
    } catch (error) {
      c.lastError = { kind: "reg", error };
      setStatus(c, t("Not saved: {why}", { why: shownReason(msg(error)) }));
      return false;
    } finally {
      settle(c);
      if (ctx === c) notify();
    }
  }

  async function storeRegistrationNow(c, record, fixedInstances, movingInstances) {
    c.namingRegistration = true;
    const ready = await readyFor(c, REGISTRATIONS, () => void (c.namingRegistration = false));
    if (!ready) return false;
    const { who, metadata } = ready;
    const O = objectsApi();
    const set = O.regSetOf(record.moving && record.moving.forUid, record.fixed && record.fixed.forUid);
    // The user's REG of the pair in the study, and the one this session stored (a host source without addObjects never lists it).
    const regs = c.regStored.get(`${who.key}\n${set}`);
    // One that came in while this was being saved, and that nobody was told of, stays.
    const seen = O.ownInForce(metadata, who.key, set)
      .filter((o) => o.set === set && c.regSeen.has(o.sop))
      .map((o) => o.sop);
    const supersedes = withHidden([...seen, ...(regs ? [regs] : []), ...sentSet(who.key, set).map((item) => item.sop)]);
    const built = O.buildRegistration({
      facts: factsOf(metadata), metadata, record, fixedInstances: fixedInstances || [], movingInstances: movingInstances || [],
      by: who.name, user: who.key, supersedes, now: new Date(),
    });
    const res = await storeOneOffs([built], supersedes, { what: REGISTRATIONS });
    const kept = [...res.stored, ...(res.queued || [])].includes(built.sopInstanceUid);
    if (kept) c.regStored.set(`${who.key}\n${set}`, built.sopInstanceUid);
    if (res.stored.length) await finishDraft(c); // a download is kept in the draft: the files are not in the study folder yet
    return kept;
  }

  function can(capability) {
    if (!offered()) return false;
    const caps = ctx && ctx.sink && ctx.sink.capabilities;
    return !!(caps && typeof caps.has === "function" && caps.has(capability));
  }

  async function downloadInstead() {
    const c = ctx;
    const Download = downloadSinkClass();
    if (!c || !c.lastFailed || !Download) return { stored: [], failed: [] };
    if (stopped(c)) return { stored: [], failed: switchedOff(c.lastFailed.objects) };
    let { objects, supersedes } = c.lastFailed;
    const { handlers, picture } = c.lastFailed;
    if (picture && (await isOutdated(c, picture))) {
      if (ctx === c) {
        setLastFailed(c, null);
        c.downloadFallback = false;
        notify();
      }
      return { stored: [], failed: [] };
    }
    // A download stores all it is given in one call: the deferred groups the refused save never built go in it too, built
    // from what is downloaded (as a save to a download sink does).
    const ok = new Set(objects.map((o) => o.sopInstanceUid));
    const more = [];
    for (const h of handlers) {
      if (!h.morePending || typeof h.more !== "function") continue;
      h.morePending = false;
      let objs = [];
      try {
        objs = h.more(ok) || [];
      } catch (error) {
        if (root.console) root.console.warn(`[save] the ${h.name} deferred objects could not be built:`, error);
        continue;
      }
      const enc = encodeAll(objs);
      more.push(...enc.encoded);
      h.sops.push(...objs.map((o) => o.sopInstanceUid));
    }
    if (more.length) {
      objects = [...objects, ...more];
      supersedes = [...new Set([...supersedes, ...supersedesOf(more)])];
    }
    const sink = new Download({ doc: root.document });
    const res = await storeThrough(c, sink, objects, supersedes);
    if (ctx !== c) return res;
    if (res.stored.length) c.downloaded = c.downloadedHere = true;
    tellParts(handlers, res.stored, res.failed);
    const storedSet = new Set(res.stored);
    const storedObjects = objects.filter((o) => storedSet.has(o.sopInstanceUid));
    const note = storedObjects.length ? await joinStudy(c, storedObjects) : "";
    if (ctx !== c) return res;
    c.lastError = null;
    const again = new Set(res.failed.map((f) => f.sopInstanceUid));
    setLastFailed(c, again.size ? { objects: objects.filter((o) => again.has(o.sopInstanceUid)), supersedes, handlers, picture } : null);
    c.downloadFallback = false;
    if (again.size) c.lastError = { kind: res.failed[0].kind || "unknown", error: res.failed[0].error };
    setStatus(c, describe(c, { stored: res.stored, failed: res.failed, skipped: [] }, "Downloaded") + note);
    await finishDraft(c);
    return res;
  }

  // The unsaved work of one part as files, for a sink that doesn't take what it makes. What is downloaded counts as stored, as with
  // Download instead. -> {stored, failed}
  async function downloadPart(name) {
    const c = ctx;
    const nothing = { stored: [], failed: [] };
    const p = parts.get(name);
    if (!c || !p || c.saving || !downloadSinkClass() || stopped(c)) return nothing;
    try {
      const who = await identityApi().ensure(c.identity, { doc: root.document });
      if (ctx !== c) return nothing;
      c.names.set(who.key, String(who.name));
      await becomeUser(c, who.key);
      await objectsReady(c);
      const metadata = currentMetadata();
      if (ctx !== c || heldOf(p)) return nothing;
      if (!metadata) throw new Error("the study is not loaded yet");
      const now = new Date();
      const b = p.build({ facts: factsOf(metadata), metadata, user: who.key, by: who.name, now, saveId: newSaveId(now) });
      const { encoded, failed } = encodeAll(b.objects);
      const skipped = (b.skipped || []).map((s) => ({ ...s, part: name }));
      if (!encoded.length) {
        setStatus(c, describe(c, { stored: [], failed, skipped }, "Downloaded"));
        return { stored: [], failed };
      }
      setLastFailed(c, { objects: encoded, supersedes: supersedesOf(encoded), handlers: [{ name, onStored: b.onStored, kept: b.kept, sops: encoded.map((o) => o.sopInstanceUid) }] });
    } catch (error) {
      if (ctx === c) setStatus(c, error && error.name === "AbortError" ? t("Not saved: no name was given") : t("Not saved: {why}", { why: shownReason(msg(error)) }));
      return nothing;
    }
    return downloadInstead();
  }

  // The name asked for again (the Save menu's Change...), whatever is stored: the modal, then the identity's set(). The
  // previous user's records go read-only and the new user's become editable. -> {name, key} | null (cancelled, or an
  // identity that can't be changed: a host's plugin without set()).
  async function changeName() {
    const c = ctx;
    if (!c || !c.identity || typeof c.identity.set !== "function") return null;
    if (c.saving) return null; // the save about to mark records stored must finish first
    let who;
    let prefill = "";
    try {
      const now = await c.identity.current();
      prefill = now && now.name ? String(now.name) : "";
    } catch (error) {
      prefill = "";
    }
    try {
      who = await identityApi().ensure({ current: () => null, set: (name) => c.identity.set(name) }, { doc: root.document, prefill });
    } catch (error) {
      if (error && error.name === "AbortError") return null;
      c.lastError = { kind: "identity", error };
      setStatus(c, t("The name was not changed: {error}", { error: msg(error) }));
      return null;
    }
    if (ctx !== c) return null;
    await whenIdle(c); // a save started while the modal was open (the host API) stores the old user's records first
    if (ctx !== c) return null;
    const became = await becomeUser(c, who.key, { refuseUnkept: true });
    if (ctx !== c) return null;
    if (became.refused) {
      // The previous name back (the modal already set the new one).
      if (prefill) {
        try {
          await c.identity.set(prefill);
        } catch (error) {
          if (root.console) root.console.warn("[save] the previous name could not be put back:", error);
        }
      }
      return null;
    }
    scheduleDraft();
    notify();
    return who;
  }

  // ---- the Save button (src/shell/markup.js: #dv-save-group, #dv-btn-save with #dv-save-badge, the menu's
  // #dv-save-name, #dv-save-download and #dv-save-discard, #dv-save-note) ----

  const downloadedNote = () => t("Downloaded \u2014 add the files to the study folder to keep them with it");

  // The Save button's redraw, at most once a frame: a keystroke in the Report tab, a measurement commit and a key image
  // toggle each call it, and a redraw asks every part for its state. A save starting or ending redraws at once: the
  // buttons are aria-disabled from the click on.
  function notify() {
    const c = ctx;
    if (!c || !c.ui) return;
    if (c.shownSaving !== !!c.saving) {
      c.shownSaving = !!c.saving;
      c.ui.refresh();
      return;
    }
    if (c.notifyPending) return;
    c.notifyPending = true;
    const run = () => {
      c.notifyPending = false;
      if (ctx === c && c.ui) c.ui.refresh();
    };
    const frame = c.deps.requestAnimationFrame || root.requestAnimationFrame;
    if (typeof frame === "function") frame(run);
    else later(run, 0);
  }

  function bindUi(c, doc) {
    const get = (id) => (!doc || typeof doc.getElementById !== "function" ? null : DV.byId ? DV.byId(id, doc) : doc.getElementById(id));
    const group = get("dv-save-group");
    const button = get("dv-btn-save");
    if (!group || !button) return null;
    const badge = get("dv-save-badge");
    const nameItem = get("dv-save-name");
    const downloadItem = get("dv-save-download");
    const discardItem = get("dv-save-discard");
    const note = get("dv-save-note");
    // With chrome "compact" (src/index.js) Save is on the toolbar's row, and the toolbar's Save as DICOM (hidden there by the
    // sheet) is this item of its menu: one save control. Offered when the button itself would be shown.
    const imageItem = get("dv-save-image");
    const offersImage = () => {
      const image = get("btn-save-image-dicom");
      return !!group.closest(".dv-chrome-end") && !!image && image.style.display !== "none" && !image.hasAttribute("data-dv-off");
    };
    // "Save images to": a line for each of the patient's studies, painted as the menu opens (it is of the active pane).
    const studiesHead = get("dv-save-studies");
    const studiesEnd = get("dv-save-studies-end");
    const activePane = () => (c.grid && c.grid.activeController) || null;
    function studyRow({ studyUid, label, chosen }) {
      const row = doc.createElement("li");
      row.setAttribute("role", "presentation");
      row.setAttribute("data-dv-save-study", studyUid);
      const link = doc.createElement("a");
      link.href = "#";
      link.setAttribute("role", "menuitemradio");
      link.setAttribute("aria-checked", String(chosen));
      const mark = doc.createElement("span");
      mark.className = "glyphicon glyphicon-ok";
      mark.setAttribute("aria-hidden", "true");
      if (!chosen) mark.style.visibility = "hidden";
      const text = doc.createElement("span");
      text.dir = "auto";
      text.textContent = label;
      link.append(mark, " ", text);
      link.addEventListener("click", (event) => {
        event.preventDefault();
        chooseImageStudy(activePane(), studyUid);
      });
      row.append(link);
      return row;
    }
    function paintStudies() {
      if (!studiesHead) return;
      const image = get("btn-save-image-dicom");
      const isOffered = !!image && image.style.display !== "none" && !image.hasAttribute("data-dv-off");
      const studies = isOffered ? imageStudies(activePane()) : [];
      studiesHead.hidden = !studies.length;
      if (studiesEnd) studiesEnd.hidden = !studies.length;
      for (const row of studiesHead.parentNode.querySelectorAll("[data-dv-save-study]")) row.remove();
      studiesHead.after(...studies.map(studyRow));
    }
    let token = 0;
    const setHidden = (el, hidden) => {
      if (el) el.hidden = !!hidden;
    };
    const canRename = () => !!(c.identity && typeof c.identity.set === "function");

    function refresh() {
      if (ctx !== c) return;
      const st = state();
      const total = totalOf(st.dirty);
      // Another user's held work is not this user's to save: told apart from the count ("held"), and in the title.
      const heldBy = [...new Set(Object.values(st.held || {}))];
      const heldLine = heldBy.length ? t("{name}'s unsaved work is held on the page, not yours", { name: heldBy.join(", ") }) : "";
      const heldNote = heldLine ? `; ${heldLine}` : "";
      if (badge) {
        badge.textContent = total ? String(total) : heldBy.length ? t("held") : "";
        badge.classList.toggle("dv-save-held", !!heldBy.length);
        badge.title = heldLine;
      }
      // aria-disabled, not disabled: a focused button keeps its focus through a save.
      button.setAttribute("aria-disabled", st.saving ? "true" : "false");
      button.classList.toggle("disabled", st.saving);
      for (const item of [nameItem, downloadItem, discardItem]) if (item) item.classList.toggle("disabled", st.saving);
      if (downloadItem) downloadItem.setAttribute("aria-disabled", st.saving ? "true" : "false");
      const image = get("btn-save-image-dicom");
      if (image) {
        image.setAttribute("aria-disabled", st.saving ? "true" : "false");
        image.classList.toggle("disabled", st.saving);
        // Shown with Save Image when the sink can store it: the toolbar may have painted before this session was active.
        const png = get("btn-save-image");
        image.style.display = !(png && png.style.display !== "none" && can("sc")) ? "none" : "";
      }
      button.title = (st.saving ? t("Saving...") : total ? tn("Save {n} change to the study", "Save {n} changes to the study", total) : t("Save your work to the study")) + heldNote;
      if (imageItem) {
        setHidden(imageItem, !offersImage());
        imageItem.classList.toggle("disabled", st.saving);
        imageItem.setAttribute("aria-disabled", st.saving ? "true" : "false");
      }
      setHidden(downloadItem, !st.downloadFallback);
      setHidden(discardItem, !st.discardable);
      if (discardItem) {
        discardItem.setAttribute("aria-disabled", st.saving ? "true" : "false");
        if (st.discardable) {
          discardItem.textContent = tn("Discard {n} object that could not be stored\u2026", "Discard {n} objects that could not be stored\u2026", st.discardable);
        }
      }
      if (note) {
        // What failed after it was sent stays said until it is saved; what is on its way, until it is at the server.
        const failure = st.failures.length ? failedText(c) : "";
        const text = failure || (st.queued ? t("Saving...") : st.downloaded ? downloadedNote() : "");
        note.textContent = text;
        const old = [...c.out.values()].some((item) => item.shown && Outbox.onItsWay(item));
        const onWay = !st.queued
          ? ""
          : old
            ? tn(
              "{n} object on the way to the server, some since the study was open before: Save sends those again",
              "{n} objects on the way to the server, some since the study was open before: Save sends those again",
              st.queued,
            )
            : tn("{n} object on the way to the server", "{n} objects on the way to the server", st.queued);
        note.title = failure || (st.queued ? `${onWay}${looseNote(c)}` : "");
        note.classList.toggle("dv-save-failed", !!failure);
        setHidden(note, !text);
      }
      group.hidden = false;
      const mine = (token += 1);
      Promise.resolve()
        .then(() => (c.identity && typeof c.identity.current === "function" ? c.identity.current() : null))
        .then((who) => {
          if (mine !== token || ctx !== c || !nameItem) return;
          const name = who && who.name ? String(who.name) : "";
          nameItem.textContent = name
            ? canRename() ? t("Saving as {name} \u00b7 Change\u2026", { name }) : t("Saving as {name}", { name })
            : t("Set your name\u2026");
          nameItem.setAttribute("aria-disabled", (name && !canRename()) || ctx.saving ? "true" : "false");
        })
        .catch(() => {});
    }

    const on = [];
    const listen = (el, fn) => {
      if (!el) return;
      const handler = (event) => {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        fn(event);
      };
      el.addEventListener("click", handler);
      on.push(() => el.removeEventListener("click", handler));
    };
    listen(button, () => {
      if (!c.saving) save();
    });
    listen(nameItem, () => {
      if (canRename() && !c.saving) changeName();
    });
    listen(downloadItem, () => {
      if (!c.saving) downloadInstead().then(notify, notify);
    });
    listen(imageItem, () => {
      const image = get("btn-save-image-dicom");
      if (image && !c.saving && offersImage()) image.click();
    });
    listen(discardItem, () => {
      const ask = c.saving ? "" : discardQuestion(c);
      if (ask && typeof root.confirm === "function" && root.confirm(ask)) discardFailed();
    });
    listen(get("dv-save-toggle"), () => {
      refresh();
      paintStudies();
    });
    return {
      refresh,
      off() {
        for (const fn of on) fn();
        group.hidden = true;
      },
    };
  }

  // ---- lifecycle ----

  function init({ studyUid, studyStore, grid, source, sink, identity, studies, setStatus: status, deps } = {}) {
    if (ctx) return true;
    if (!studyUid || !studyStore || !sink || typeof sink.store !== "function") return false;
    const d = isObj(deps) ? deps : {};
    ctx = {
      studyUid,
      studyStore,
      grid,
      source,
      sink,
      studies,
      imageStudy: new Map(), // the study of the images -> the study the reader wants them saved to (chooseImageStudy)
      deps: d,
      identity: null,
      setStatus: typeof status === "function" ? status : defaultSetStatus,
      debounceMs: Number.isFinite(d.debounceMs) ? d.debounceMs : DEBOUNCE_MS,
      me: "",
      regStored: new Map(), // "<user>\n<set>" -> the REG this session stored last
      restored: new Set(),
      draft: null, // the restored draft entry: {user, parts, downloaded?}
      changedAt: 0, // when the session's work last changed (ms; 0: as restored, or nothing yet)
      previousReport: [], // earlier unsaved report versions a merge kept (the draft's previousReport)
      lastDraftError: null,
      names: new Map(), // user key -> display name, as the identity gave it
      held: new Map(), // part name -> {key, name}: its fields hold that user's unkept work (becomeUser)
      draftKey: null, // the draft entry this session restored or last wrote ("": before any name was known)
      // user key -> this tab's own content of that entry as it last wrote it or brought it in: for what has no history
      // (the parts of a host, `downloaded`)
      ownBase: new Map(),
      draftChain: Promise.resolve(),
      writing: 0, // writes of the draft that aren't over
      draftTimer: null,
      stored: null, // {raw, text}: the study's draft as the store last gave or took it, and as JSON (null: not read yet)
      asked: 0, // how often something came that a draft has to have, and up to where one was written
      written: 0,
      handed: -1, // `asked` as the sink was last given the work in the turn the page went
      unanswered: new Set(), // what the draft store was asked and hasn't answered in time (inTime)
      out: new Map(), // what was sent and isn't at the server yet (see "on its way to the server")
      settled: new Set(), // the SOPs of it that are done with
      dropped: new Set(), // the SOPs of it that the sink refused (their parts have them as unsaved), and those of `past`
      past: new Map(), // sop -> item: listed for LISTED_MS without a word of the host, so no draft has them any more
      taken: new Set(), // the SOPs that came from the current user's draft
      words: new Map(), // what was said of objects that only the stored draft has (tellDraft)
      telling: false,
      sending: new Set(), // the SOPs a store() that runs was given
      early: new Map(), // sop -> {state, error}: a status for an object this session doesn't know (yet)
      told: 0, // objects that came to the server since the status line last said so
      checking: null,
      failedLine: "", // the status line as sayFailed set it
      watching: null, // the timer of watchDraft
      inDraft: null, // the SOPs of it that the draft has, once one was written
      offStatus: null,
      newerDraft: false, // the stored draft is a newer viewer's
      newerShown: false,
      expired: false, // the stored draft has an entry of which nothing is left to keep
      readingAgain: false, // showStudyAgain runs
      doneLine: null, // makes the line that ends the save that runs, shown when it is done (sayDone)
      // The objects in force beside others that the reader was told of.
      toldSeveral: new Set(),
      // The registrations in force that the reader has seen, or was told of: a new one of the pair replaces them.
      regSeen: new Set(),
      coloursStored: new Map(), // `${user}\n${set}` -> the SOP of the colours last stored (storeColours)
      waits: false, // the status line says that something is on its way
      openLine: null, // the status line as the opening left it
      sayOnceLoaded: "",
      restoring: false,
      started: false,
      running: null,
      follow: null,
      finishing: null, // the host's save that runs (finish)
      saving: false,
      idleWaiters: [],
      objectsReady: null,
      lastError: null,
      lastFailed: null,
      downloadFallback: false,
      unavailableShown: false,
      downloaded: false,
      downloadedHere: false,
      followOnly: null,
      status: "",
      statusSeq: statusCount,
      offs: [],
      ui: null,
      offered: offered(), // whether saving was offered when the config was last looked at
      everOffered: offered(),
      closed: null, // a promise that close() resolves
      sayClosed: null,
    };
    ctx.closed = new Promise((resolve) => { ctx.sayClosed = resolve; });
    watchPage(d.win || root);
    const ids = identityApi();
    ctx.identity = identity || (ids && typeof ids.forSession === "function" ? ids.forSession() : null);
    const MS = measurementSave();
    if (MS && typeof MS.isActive === "function" && MS.isActive()) register(MeasurementPart.create(host));
    const KI = keyImagesApi();
    const kept = !!KI && ["isActive", "isOpen"].some((name) => typeof KI[name] === "function" && KI[name]());
    if (kept && typeof KI.fromMetadata === "function") register(KeyImagePart.create(host));
    if (DV.segmentations && DV.segmentationEditor) {
      const part = register(SegmentationPart.create(host));
      ctx.offs.push(() => part.close());
    }
    if (DV.parametricMaps) {
      const part = register(SegmentationPart.create(host, ParametricMapOwn.PART));
      ctx.offs.push(() => part.close());
    }
    const hooks = hooksApi();
    if (hooks && typeof hooks.add === "function") {
      for (const name of ["onMeasurementsChanged", "onKeyImagesChanged"]) ctx.offs.push(hooks.add(name, () => { scheduleDraft(true); notify(); }));
    }
    // What a saved measurement reads can change without an edit (measurement-save.js planSeriesSave).
    if (MS && typeof MS.onAny === "function") ctx.offs.push(MS.onAny(notify));
    const doc = d.doc || root.document;
    if (doc && typeof doc.addEventListener === "function") {
      const c = ctx;
      const onChanged = (event) => {
        if (ctx !== c || !event || !event.detail) return;
        if (event.detail.studyInstanceUID !== c.studyUid) {
          if (c.started) reviewSent(c); // an image may have gone there
          return;
        }
        // The study changed: its cached marker scan (DVObjects) is read again.
        const O = objectsApi();
        if (O && typeof O.forgetScan === "function") O.forgetScan(currentMetadata());
        if (!c.started) return;
        hydrate(c, false).catch(() => {});
      };
      doc.addEventListener("dv:study-metadata-changed", onChanged);
      ctx.offs.push(() => doc.removeEventListener("dv:study-metadata-changed", onChanged));
    }
    const c = ctx;
    listenToStatus(c);
    if (source && typeof source.on === "function") {
      try {
        source.on("studychanged", () => ctx === c && c.started && reviewSent(c));
      } catch (error) {
        /* a source without it: the study's metadata says it (hydrate) */
      }
    }
    ctx.ui = bindUi(c, doc);
    notify();
    ctx.ready = start(c).catch((error) => {
      if (root.console) root.console.warn("[save] the draft could not be restored:", error);
    });
    return true;
  }

  function state() {
    const dirty = { measurements: 0, keyImages: false, report: false };
    let unsavable = 0;
    for (const p of parts.values()) {
      const d = dirtyOf(p);
      unsavable += d.unsavable;
      if (["measurements", "segmentations", "parametricMaps"].includes(p.name)) dirty[p.name] = d.savable + d.unsavable;
      else dirty[p.name] = !!(d.savable || d.unsavable);
    }
    const c = ctx;
    const failures = c ? failedSent(c) : [];
    const objects = failures.filter((item) => !item.part).length;
    if (objects) dirty.objects = objects;
    const waiting = c ? [...c.out.values()].filter((item) => Outbox.onItsWay(item) && !c.sending.has(item.sop)) : [];
    return {
      dirty,
      unsavable,
      queued: waiting.length,
      queuedParts: [...new Set(waiting.filter((item) => item.part && item.user === c.me).map((item) => item.part))],
      failures: failures.map(({ sop, kind, part, error }) => ({ sopInstanceUid: sop, kind, part, error })),
      discardable: c ? discardable(c).length : 0, // failed objects that can be given up
      saving: !!(c && c.saving),
      lastError: c ? c.lastError : null,
      downloadFallback: !!(c && c.downloadFallback),
      downloaded: !!(c && c.downloaded),
      status: c ? c.status : "",
      statusSeq: statusCount,
      // Another user's unsaved work held on the page (not this user's, never saved as theirs): part name -> whose.
      held: c ? heldNow() : {},
    };
  }

  // The last write of a study that is closed (`under`: it is under way already). It stays in `closing` until it has worked.
  function writeLast(c, snap, under = false) {
    closing.set(c, snap);
    (under ? c.draftChain : queueDraft(c, snap, { quiet: true })).then(() => {
      if (pending(c)) return;
      closing.delete(c);
      if (!ctx && !closing.size && offPage) offPage();
    });
  }

  function close() {
    const c = ctx;
    if (!c) return;
    // What changed in the last moment is written too: the work as it is now, after this returns.
    const last = pending(c) && canDraft(c) && !c.restoring ? draftSnapshot(c) : null;
    const timed = !!c.draftTimer;
    if (last && leaving) handOver(c, last);
    if (c.draftTimer) {
      cancel(c.draftTimer);
      c.draftTimer = null;
    }
    if (last) writeLast(c, last, !timed && c.writing > 0);
    if (c.watching) cancel(c.watching);
    listenClosed(c);
    for (const off of c.offs) {
      try {
        off();
      } catch (error) {
        /* already gone */
      }
    }
    if (c.ui) c.ui.off();
    ctx = null;
    setLastFailed(c, null);
    tellDraft(c); // what it still held back
    c.sayClosed();
    for (const wake of c.idleWaiters.splice(0)) wake(); // a name change waiting on a save gives up
    parts.clear();
    if (!closing.size && offPage) offPage();
  }

  return {
    init,
    ready: () => (ctx && ctx.ready) || Promise.resolve(),
    state,
    save,
    finish,
    notOpen,
    storeObjects,
    saveImage,
    imageStudies,
    chooseImageStudy,
    storeRegistration,
    storeColours,
    user: () => (ctx ? ctx.me : ""),
    can,
    downloadInstead,
    downloadPart,
    changeName,
    register,
    part: (name) => parts.get(name) || null,
    changed: partChanged,
    reportPart,
    unsavedText,
    shownReason,
    discardHeld,
    discardFailed,
    flushDraft: () => writeDraft(),
    keepDraft,
    edits: () => editCount,
    wouldLose,
    drafted,
    close,
    // The host's config changed: what may be saved now is offered, and what changed meanwhile is kept as a draft.
    refresh() {
      if (!ctx) return;
      const was = ctx.offered;
      ctx.offered = offered();
      ctx.everOffered = ctx.everOffered || ctx.offered;
      if (ctx.offered && !was) {
        scheduleDraft();
        tellDraft(ctx);
      }
      // A save that waits for the name ends (and says so).
      if ((!ctx.offered && was) || (ctx.namingRegistration && !allowed(REGISTRATIONS))) {
        const asking = identityApi();
        if (asking && typeof asking.dismiss === "function") asking.dismiss();
      }
      if (!ctx.offered && was) {
        // Work that is not saved stays on the page.
        const n = [...parts.values()].reduce((sum, p) => sum + dirtyOf(p).savable + dirtyOf(p).unsavable, 0);
        if (n && !ctx.saving) {
          setStatus(ctx, tn("Saving was switched off: {n} change not saved stays on this page", "Saving was switched off: {n} changes not saved stay on this page", n));
        }
      }
      notify();
    },
    isActive: () => !!ctx,
  };
});
