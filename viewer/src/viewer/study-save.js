/**
 * The save controller: what the user made in the open study (measurements; key images and the report register their own
 * parts) is written as DICOM objects through the session's sink (DcmnormViewer.sink(), spec section 5.3), next to the study,
 * and read back as the user's own editable work. Unsaved work is kept as a draft (sink.saveDraft) meanwhile. The page's Save
 * button (#dv-btn-save, its badge, its menu) is wired here when the page has it.
 *
 * Global `DVStudySave` (classic script, after measurement-save.js, key-images.js and findings-panel.js; module.exports in
 * node):
 *   init({studyUid, studyStore, grid, source, sink, identity?, setStatus?, deps?}) -> boolean   false without a sink
 *   ready() -> Promise       the draft restored and the first hydration started (tests wait for it)
 *   state() -> {dirty: {measurements: number, keyImages: boolean, report: boolean, objects?: number}, unsavable, saving,
 *               queued, queuedParts, failures, discardable, lastError: {kind, error} | null, downloadFallback, downloaded, status, statusSeq}
 *     queued: how many objects are on their way to the server (safe on this computer: not in `dirty`); queuedParts: the part
 *     names of the current user's. failures: [{sopInstanceUid, kind, part, error}], what of theirs failed after it was sent,
 *     counted in `dirty` again; objects: those of them that are no part's (images, registrations, a host's objects).
 *     discardable: how many of the failed ones discardFailed() would give up.
 *     statusSeq: counts the status lines set, over the page's life (a caller tells whether a call of its own set one).
 *     dirty.measurements: the savable-unsaved changes plus the records that can't be saved (the badge number).
 *     downloaded: objects were downloaded (a DownloadSink, or Download instead), so they are not in the study's folder:
 *     the draft is kept, flagged `downloaded: true`, and cleared once a later session finds them part of the study.
 *   save({only?: [part names]}) -> Promise<{stored, queued?, failed, skipped, cancelled?}>   never rejects
 *     queued: as stored for the parts and the study; settled later (see "on its way to the server" below).
 *     A call while a save runs shares it, then runs once more only if a part still has savable dirt (records that can't
 *     be saved never make it run again). The order: DVIdentity.ensure (a cancelled name prompt stores nothing and leaves
 *     the draft as it is: {cancelled: true}) -> DVObjects.initObjects() once -> each selected part's build -> encode ->
 *     the objects into the draft (not for a download) -> sink.store(objects, {supersedes: the union of every object's marker supersedes in this call; a sink acting on it
 *     must apply it only to the objects it actually stored}) -> each part's onStored (only what was stored counts:
 *     a failed object leaves its records unsaved, and as the markers live inside the objects it supersedes nothing) ->
 *     source.addObjects(stored) when the source can, then studyStore.reloadStudyMetadata -> the status line -> the
 *     draft: cleared when nothing is left (savable or not; a DV_DRAFTS_UNAVAILABLE there is silent) and nothing was
 *     downloaded, else rewritten with the parts still dirty (every part, after a download). The identity, once ensure()
 *     gives it (or a later hydration finds it), claims the read-only records of that user's own stored GSPS before
 *     anything is planned: hydrated before the user was known, they must not read as deleted.
 *   storeObjects(objects, {supersedes}) -> Promise<{stored, failed}>   one-off builder outputs (SC, REG): encoded, stored,
 *     added to the source and the metadata reloaded, like a save.
 *   saveImage(controller) -> Promise<{stored, failed, skipped}>   the controller's shown image (controller.captureRgb) as a
 *     Secondary Capture through storeObjects; refused (empty result) when the sink has no "sc", and while a save runs (the
 *     status line says so).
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
 *   changeName() -> Promise<{name, key} | null>   the name modal again (the Save menu's Change...); the previous user's records go
 *     read-only, the new user's become editable; null when cancelled or the identity can't be set. A name confirmed while a
 *     save runs (one started through the API while the modal was open) takes effect when that save is done.
 *   discardFailed() -> number   gives up what failed after it was sent and is no part's, and what the storage of a host without
 *     onStatus has all the same (the Save menu's Discard..., which asks first). -> how many
 *   unsavedText({onlyLost?}) -> string   what closing would leave unsaved, for the question before it ("": nothing)
 *   register(part) | part(name) | changed() (a part's own change: rewrite the draft, redraw the badge) | flushDraft() | close()
 *   reportPart(view) -> the "report" part over the Report tab (src/viewer/report-tab.js registers it): one Comprehensive SR
 *     (DVObjects.buildReportSr) per save, superseding the user's previous report SR (marker set "sr") and naming it as the
 *     predecessor; the tab's "Save report" saves it alone (save({only: ["report"]})). Its stored() is the saved state.
 *     With "Also save a PDF" ticked (and a sink with "pdf") the same save adds the report as an Encapsulated PDF
 *     (DVObjects.renderReportPdf + buildEncapsulatedPdf, series "Report PDF"), superseding the user's previous one (set "pdf").
 *     Unticked, the SR supersedes the user's current report PDF instead (an older PDF would misrepresent the report).
 *   part = {name, dirty() -> {savable: boolean | number, unsavable?: number}, build(ctx) -> {objects, skipped, onStored(
 *     {stored: [sop], failed: [{sopInstanceUid, error}]})}, draft() -> unknown, restore(draft, {clean}: only as it was sent, so newer work in the study wins), skipped?() -> [{id, reason}]}
 *     ctx = {facts, metadata, user, by, now, saveId}; user is the identity key (the marker's user, and the GSPS records' `by`),
 *     by the display name (the report record's `by`, shown as "Saved ... by <name>").
 *     optional: sent(item) (an object of an earlier session that is on its way is the last one stored, and what the draft has as
 *     unsaved and is as it is in that object is saved), gone() -> Map(record id -> {rev, at, drafted}) (what the user deleted),
 *     several() -> {n, sops} (how many saves are in force beside each other), takeNewer(written, part, gone) (another tab's later
 *     version of what is unchanged here), onSent() (what is on its
 *     way changed), build's `kept` ({sop: what sent() needs of that object}), hydrate(metadata, {first}) (the study's metadata
 *     is loaded or changed; first: the first load) and onUser(key,
 *     previous) (the user became known or changed).
 *     On a name change the previous user's unsaved work (measurements, key image list, report) goes to their own draft
 *     entry and leaves the session; the new user's stored work, and their own draft entry, come in.
 *     This file registers "measurements" and, when key images are active, "keyImages"; the Report tab registers reportPart.
 *
 * Drafts: DVHooks onMeasurementsChanged / onKeyImagesChanged and changed() debounce 500 ms into sink.saveDraft(studyUid,
 * {v: 2, users: {"<user key>": {parts: {name: part.draft()}, changedAt, gone?, downloaded?, outbox?, clean?}}}): one draft per study with each
 * user's work under their own key ("" for work made before any name was known), the current user's entry holding every
 * part that has dirt (none: their entry is removed; no entry left: saveDraft(uid, null)). A DV_DRAFT_TOO_LARGE or
 * DV_DRAFT_QUOTA rejection is put on the status line and in lastError (kind "draft"); the work stays in memory.
 * A draft of a newer version of the viewer (v > 2) is neither read nor written over.
 * Unsaved work is never copied across users and never overwritten. At init the "" entry (and a v1 draft {v: 1, user?,
 * parts} without a user) is restored; once the user is known (at init, or named later) that work is theirs: it moves into
 * their entry, the "" entry goes, and their own entry is merged in (measurements per record: the later version by the counters in
 * the part's `rev`, record-versions.js, or both of two that don't know of each other; key images: the union of the lists; the report:
 * the later one by its counters, else by its changedAt, set by every edit, the differing loser kept in the entry's previousReport;
 * all without what the entry's `gone` says was deleted). In a draft without counters an unsaved edit beats a clean copy, and two
 * unsaved edits go by their changedAt. Another user's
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
 * What is in force is said by the markers, never by a time: an object that another one of the same person names isn't. Two computers that
 * didn't know of each other leave several objects of a set in force (tellSeveral): measurements are shown together and count as
 * unsaved; of key images, reports and registrations the newest is shown. The next save supersedes all of them.
 *
 * Measurements: planned by DVMeasurementSave.planSeriesSave against the user's own stored GSPS (DVObjects.ownInForce), built by DVObjects.planMeasurementGsps. A series whose measurements can
 * no longer have a GSPS (or have all been deleted) gets a tombstone over its old one; the records that can't be saved are
 * reported and stay in the draft. Hydration (DVMeasurementSave.hydrate) runs once the study's metadata is loaded and on
 * every dv:study-metadata-changed: the stored GSPS SOPs the user's work already knows (the draft's, then each save's)
 * are not brought back, so a delete stands.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVStudySave = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});

  const Versions = typeof module === "object" && module.exports ? require("./record-versions.js") : root.DVRecordVersions;
  const Outbox = typeof module === "object" && module.exports ? require("./study-outbox.js") : root.DVStudyOutbox;

  const DEBOUNCE_MS = 500;
  const LOAD_POLL_MS = 500;
  const LOAD_POLL_TRIES = 240;
  const MARKER_TAG = "00992011"; // (0099,2011) under DCMNORM VIEWER at (0099,0020): common.js PRIVATE.markerTag
  const RECORDS_TAG = "00992010";

  const SKIP_TEXT = {
    mpr: "MPR",
    colour_image: "colour images",
    image_size_unknown: "image size unknown",
    sop_class_unknown: "image type unknown",
    not_drawable: "incomplete",
    series_mismatch: "series mismatch",
    not_in_study: "not in the study",
    other_study: "another study",
    pdf_failed: "the PDF could not be made",
    not_image: "not an image",
    bad_frame: "no such frame",
  };
  const PART_NOUN = { measurements: ["measurement", "measurements"], keyImages: ["key image", "key images"], report: ["report item", "report items"] };

  const parts = new Map();
  let ctx = null;
  // Status lines set, over the page's life: never reset by a close() and init() (a caller comparing it across a store
  // that outlived its controller must not see it go back).
  let statusCount = 0;

  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const num = (v) => (v === true ? 1 : typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const msg = (e) => String((e && e.message) || e || "error");
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`;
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
  function setStatus(c, text) {
    if (!c || ctx !== c) return;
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

  // The patient and study facts every object copies: from the study's first instance.
  function factsOf(metadata) {
    for (const series of (metadata && metadata.series) || []) {
      for (const inst of series.instances || []) {
        if (!inst) continue;
        const { instances, ...seriesFields } = series; // eslint-disable-line no-unused-vars
        return objectsApi().studyFacts({ StudyInstanceUID: ctx.studyUid, ...seriesFields, ...inst });
      }
    }
    return objectsApi().studyFacts({ StudyInstanceUID: ctx.studyUid });
  }

  function newSaveId(now) {
    const bytes = new Uint8Array(8);
    root.crypto.getRandomValues(bytes);
    return `${now.getTime().toString(36)}-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  function newTabId() {
    const bytes = new Uint8Array(6);
    root.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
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
        if (!canDraft(c)) unkept = "this page keeps no drafts";
        else {
          // Written again while the user changed their work during the write (until it holds what is on the page).
          // Still changing after the last round: not all of it is in the draft, so it is held on the page instead.
          let written = snap;
          unkept = "it kept changing while it was written";
          for (let i = 0; i < 5; i += 1) {
            const kept = await inTime(c, queueDraft(c, written, { quiet: true }), LATE);
            if (kept === LATE || !kept) {
              unkept = kept === LATE ? "the draft store doesn't answer" : draftReason(c.lastDraftError);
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
          const held = { key: previous, name: prevName, draft };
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
        ? ["keyImages", "report"].filter((n) => parts.has(n) && !c.held.has(n) && savableOrUnknown(parts.get(n)) &&
          !(wrote && wrote.parts && wrote.parts[n] !== undefined))
        : [];
      if (dropped.length) {
        const why = "its draft could not be made";
        if (refuseUnkept) {
          setStatus(c, `The name was not changed: ${prevName}'s unsaved ${partsText(dropped)} could not be kept as a draft (${why}); save them first`);
          return { refused: true };
        }
        hold(dropped);
        setStatus(c, `${prevName}'s unsaved ${partsText(dropped)} could not be kept as a draft (${why}): they stay on the page, held for ${prevName} and not saved as yours; ${keepText(prevName)}`);
      }
      if (unkept !== null) {
        const others = ["keyImages", "report"].filter((n) => parts.has(n) && savableOrUnknown(parts.get(n)));
        if (others.length && refuseUnkept) {
          setStatus(c, `The name was not changed: ${prevName}'s unsaved ${partsText(others)} could not be kept as a draft (${unkept}); save them first`);
          return { refused: true };
        }
        hold(others);
        // Kept on the page instead: every record of theirs read-only under their name (never saved as the next user's).
        const measured = parts.has("measurements") && dirtyOf(parts.get("measurements")).savable > 0;
        if (MS && typeof MS.releaseOwn === "function") MS.releaseOwn(previous, MS.ownRecords().map((r) => r.id));
        const said = [];
        if (measured) said.push(`${prevName}'s unsaved measurements could not be kept as a draft (${unkept}): they stay on the page, read-only`);
        if (others.length) {
          said.push(`${prevName}'s unsaved ${partsText(others)} could not be kept as a draft (${unkept}): they stay on the page, held for ${prevName} and not saved as yours; ${keepText(prevName)}`);
        }
        if (said.length) setStatus(c, said.join("; "));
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
            p.restore(JSON.parse(JSON.stringify(hold.draft)));
          } finally {
            c.restoring = false;
          }
        }
      } catch (error) {
        if (root.console) root.console.warn(`[save] the ${p.name} part could not take the new user:`, error);
      }
    }
    heldChanged(c);
    if (MS && typeof MS.claimOwn === "function") for (const sop of MS.claimOwn(key)) c.knownSops.add(sop);
    // The user's own entry (from an earlier session, or written here before a name change): merged into the session's work.
    if (!c.sink || typeof c.sink.loadDraft !== "function") return {};
    await inTime(c, c.draftChain);
    const read = await readInTime(c);
    const entries = read || dict();
    if (ctx !== c || c.me !== key) return {};
    c.untouched.delete(key);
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
    const text = [said && `Your earlier unsaved work was brought in: ${said}`, over].filter(Boolean).join("; ");
    // What was being saved may be in the study meanwhile: said once that is known (start).
    if (text && sent && !c.started) c.sayOnceLoaded = text;
    else if (text) setStatus(c, text);
    if (brought.reportKept) setStatus(c, "An earlier unsaved report version was kept in your draft; the newer one is on the page");
    return { brought: said ? brought : null };
  }

  const nameOf = (c, key) => (c.names.get(key) || key);
  const partsText = (names) => (names.length > 1 ? "key images and report" : names[0] === "report" ? "report" : "key images");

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
    return [...byUser].map(([who, names]) => `${who}'s unsaved ${partsText(names)} are held on the page, not saved as yours; ${keepText(who)}`).join("; ");
  }

  const keepText = (who) => `to keep them, switch back to ${who} and save; to drop them, use Discard held work`;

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

  // "Ana's unsaved report was" / "key images and report were".
  const heldSaid = (who, names) => `${who}'s unsaved ${partsText(names)} ${names.length > 1 || names[0] === "keyImages" ? "were" : "was"}`;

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
    setStatus(c, [...byUser].map(([who, n]) => `${heldSaid(who, n.sort())} discarded`).join("; "));
    heldChanged(c);
    return true;
  }

  // "2 measurements, 1 key image, the report" for what a merge brought into the session, or "".
  function broughtText(b) {
    const out = [];
    if (b.measurements) out.push(plural(b.measurements, "measurement"));
    if (b.keyImages) out.push(plural(b.keyImages, "key image"));
    if (b.report) out.push("the report");
    return out.join(", ");
  }

  // ---- merging drafts ----

  const entryTime = (e) => (isObj(e) && Number.isFinite(e.changedAt) ? e.changedAt : 0);
  const kiKey = (r) => {
    const api = keyImagesApi();
    return api && typeof api.refKey === "function" ? api.refKey(r) : JSON.stringify([r && r.sop, r && r.frame]);
  };

  const timeOf = (side, id) => (isObj(side.changedAt) && Number.isFinite(side.changedAt[id]) ? side.changedAt[id] : 0);
  const partTime = (part) => (isObj(part) && Number.isFinite(part.changedAt) ? part.changedAt : 0);
  const reportSig = (r) => JSON.stringify([String(r.findings || ""), String(r.impression || ""), r.chosen ? r.measurementIds || [] : null]);

  // What makes two drafted measurements the same.
  const draftContent = (r) => JSON.stringify([r.type, r.points, r.text || "", r.sop, r.series, r.frame || 1, r.cal || null, r.space || ""]);
  const nonEmpty = (v) => isObj(v) && Object.keys(v).length > 0;

  // The measurements of two entries merged, record by record (`a` the session's, `b` the stored entry's; either may be missing): the
  // later version of each, by the counters (record-versions.js), without those that were deleted (`gone`). Of two that don't know of
  // each other both stay, as two versions of one measurement; an edit made from a stored object is later than what is in that object.
  // Without counters (a draft of an older viewer) an unsaved edit beats a clean copy, and of two edits the last one, by their times,
  // wins. -> {part, fromB: ids whose copy came from `b`}
  function mergeMeasurements(a, b, gone) {
    const listOf = (side) => (isObj(side) && Array.isArray(side.records) ? side.records : []).filter(isObj).map((r) => {
      const id = String(r.id);
      return { id, record: r, rev: isObj(side.rev) ? side.rev[id] : undefined, at: timeOf(side, id), gsps: (isObj(side.gsps) && side.gsps[id]) || null };
    });
    const records = [];
    const gsps = {};
    const changedAt = {};
    const rev = {};
    const fromB = [];
    for (const v of Versions.mergeRecords(listOf(a), listOf(b), gone, draftContent)) {
      records.push(v.record);
      if (v.gsps) gsps[v.id] = v.gsps;
      if (v.at) changedAt[v.id] = v.at;
      if (nonEmpty(v.rev)) rev[v.id] = v.rev;
      if (v.from === "b") fromB.push(v.id);
    }
    const carry = {};
    const carryIds = {};
    const sides = [b, a].filter(isObj);
    for (const side of sides) {
      if (isObj(side.carry)) {
        for (const [series, sops] of Object.entries(side.carry)) if (Array.isArray(sops)) carry[series] = [...new Set([...(carry[series] || []), ...sops])];
      }
      if (isObj(side.carryIds)) {
        for (const [sop, ids] of Object.entries(side.carryIds)) if (Array.isArray(ids)) carryIds[sop] = [...new Set([...(carryIds[sop] || []), ...ids.map(String)])];
      }
    }
    const knownSops = [...new Set(sides.flatMap((side) => side.knownSops || []))];
    const part = { records, gsps, knownSops, changedAt, ...(nonEmpty(rev) ? { rev } : {}), ...(nonEmpty(carry) ? { carry } : {}), ...(nonEmpty(carryIds) ? { carryIds } : {}) };
    return { part, fromB };
  }

  // The key images of two entries: the union of the lists, without those that were deleted since; the title that was set last; the
  // KOS that the list was last in step with, where one side knew the other's. -> {part, added: how many came from `b`}
  function mergeKeyImages(a, b, gone, bNewer) {
    const items = new Map(); // key -> {item, rev, at: from `a`}
    for (const side of [a, b]) {
      for (const item of isObj(side) && Array.isArray(side.items) ? side.items : []) {
        const k = kiKey(item);
        const rev = (isObj(side.rev) && side.rev[k]) || {};
        if (Versions.isGone(gone, { id: k, rev })) continue;
        if (items.has(k)) items.get(k).rev = Versions.join(items.get(k).rev, rev);
        else items.set(k, { item, rev, fromB: side === b });
      }
    }
    const rev = Object.fromEntries([...items].filter(([, v]) => nonEmpty(v.rev)).map(([k, v]) => [k, v.rev]));
    const [x, y] = [isObj(a) ? a : {}, isObj(b) ? b : {}];
    const byCount = nonEmpty(x.titleRev) || nonEmpty(y.titleRev) ? Versions.order({ rev: x.titleRev || {} }, { rev: y.titleRev || {} }) : "beside";
    const titled = byCount === "after" || (byCount !== "before" && !bNewer) ? [x, y] : [y, x];
    const knew = (side, sop) => !!sop && Array.isArray(side.known) && side.known.includes(sop);
    const based = knew(y, x.base) && !knew(x, y.base) ? [y, x] : knew(x, y.base) && !knew(y, x.base) ? [x, y] : bNewer ? [y, x] : [x, y];
    const known = [...new Set([x, y].flatMap((side) => (Array.isArray(side.known) ? side.known : [])))];
    const titleRev = Versions.join(x.titleRev, y.titleRev);
    const part = {
      items: [...items.values()].map((v) => v.item), title: titled[0].title || titled[1].title, base: based[0].base || based[1].base || null,
      ...(known.length ? { known } : {}), ...(nonEmpty(rev) ? { rev } : {}), ...(nonEmpty(titleRev) ? { titleRev } : {}),
    };
    return { part, added: [...items.values()].filter((v) => v.fromB).length };
  }

  // Deletions of two entries ({part name: {record id: {rev, at}}}) as one; those of records that were made again go.
  function mergeGone(a, b, out) {
    const gone = {};
    for (const name of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
      const revs = new Map(); // record -> the counters of what is left of it
      for (const [id, rev] of Object.entries((out && isObj(out[name]) && out[name].rev) || {})) revs.set(Versions.rootOf(id), [...(revs.get(Versions.rootOf(id)) || []), rev]);
      const left = Object.entries(Versions.joinGone((a || {})[name], (b || {})[name])).filter(([id, g]) => !(revs.get(id) || []).some((rev) => Versions.has(rev, g.rev)));
      if (left.length) gone[name] = Object.fromEntries(left);
    }
    return gone;
  }

  // Whether an entry has work, and not only what is remembered of deletions.
  const hasWork = (e) => isObj(e) && (nonEmpty(e.parts) || !!e.previousReport || !!e.downloaded || (Array.isArray(e.outbox) && e.outbox.length > 0));
  // A copy of a stored entry, as this tab's own content of it: deletions stay whose they are.
  const ownCopy = (e) => {
    const { gone, ...rest } = JSON.parse(JSON.stringify(e)); // eslint-disable-line no-unused-vars
    return rest;
  };

  // Two entries merged (`a` the session's or the newer write, `b` the stored entry): measurements record by record, key
  // images the union of the lists, both without what was deleted (`gone`); the report that was made from the other, or of two that
  // don't know of each other the one edited last, the other kept in `previousReport` when the two texts differ (never dropped).
  // -> entry with `_merge` {fromB, keyImages, report, reportKept}
  function mergeEntries(a, b) {
    const pa = (a && a.parts) || {};
    const pb = (b && b.parts) || {};
    const bNewer = entryTime(b) > entryTime(a);
    const out = {};
    const info = { fromB: [], keyImages: 0, report: false, reportKept: false };
    // Each distinct earlier report version once (a conflict merged again on every write adds nothing new).
    const previousReport = [];
    const addVersion = (v) => {
      if (!previousReport.some((y) => JSON.stringify(y) === JSON.stringify(v))) previousReport.push(v);
    };
    for (const v of [...(Array.isArray(a.previousReport) ? a.previousReport : []), ...(Array.isArray(b.previousReport) ? b.previousReport : [])]) addVersion(v);
    const goneOf = (name) => Versions.joinGone(isObj(a.gone) ? a.gone[name] : null, isObj(b.gone) ? b.gone[name] : null);
    for (const name of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
      const x = pa[name];
      const y = pb[name];
      const gone = goneOf(name);
      if (name === "measurements" && (isObj(x) || isObj(y))) {
        const m = mergeMeasurements(x, y, gone);
        if (isObj(x) || m.part.records.length || m.part.carry) out[name] = m.part;
        info.fromB = m.fromB;
      } else if (name === "keyImages" && (isObj(x) || isObj(y))) {
        const m = mergeKeyImages(x, y, gone, bNewer);
        if (isObj(x) || m.part.items.length) out[name] = m.part;
        info.keyImages = m.added;
      } else if (!isObj(y)) out[name] = x;
      else if (!isObj(x)) {
        out[name] = y;
        if (name === "report") info.report = true;
      } else if (name === "report") {
        const is = Versions.order({ rev: x.rev, at: partTime(x) }, { rev: y.rev, at: partTime(y) });
        const counted = isObj(x.rev) && isObj(y.rev);
        const useB = is === "before" || (is !== "after" && partTime(y) > partTime(x));
        out[name] = useB ? y : x;
        if (useB) info.report = true;
        // One that was made from the other replaces it.
        if (reportSig(x) !== reportSig(y) && !(counted && (is === "before" || is === "after"))) {
          const other = useB ? x : y;
          addVersion({ findings: String(other.findings || ""), impression: String(other.impression || ""), changedAt: partTime(other) });
          info.reportKept = true;
        }
      } else {
        out[name] = bNewer ? y : x;
      }
    }
    const gone = mergeGone(a.gone, b.gone, out);
    // Only as it was sent: in every side that has the part.
    const asSent = (e, name) => !isObj(((e && e.parts) || {})[name]) || (Array.isArray(e.clean) && e.clean.includes(name));
    const clean = Object.keys(out).filter((name) => asSent(a, name) && asSent(b, name));
    return {
      parts: out,
      changedAt: Math.max(entryTime(a), entryTime(b)),
      ...(clean.length ? { clean } : {}),
      ...(previousReport.length ? { previousReport } : {}),
      ...(nonEmpty(gone) ? { gone } : {}),
      ...(a.downloaded || b.downloaded ? { downloaded: true } : {}),
      _merge: info,
    };
  }

  // A stored entry of the user merged into the session's work: the parts it has are restored as merged.
  // -> {measurements, keyImages, report, reportKept}: what it brought in.
  // `keepLive`: part names whose fields stay as they are (newer than the entry's copy, though the snapshot can't show it).
  function adoptEntry(c, stored, key, keepLive = new Set()) {
    // The session's side: its parts with dirt, and every record of its own (a stored one too: the restore keeps only the
    // records it lists).
    const live = draftSnapshot(c).entry || { parts: {}, changedAt: c.changedAt || 0 };
    // Kept live only while the snapshot can't show the part (its draft still fails); else the merge decides.
    keepLive = new Set([...keepLive].filter((n) => live.parts[n] === undefined));
    const mp = parts.get("measurements");
    if (mp && live.parts.measurements === undefined) live.parts.measurements = mp.draft();
    const merged = mergeEntries(live, stored);
    const info = merged._merge;
    delete merged._merge;
    const MS = measurementSave();
    // The records whose stored copy won and that the session has too: the session's copy goes first, so the restore
    // brings the stored one.
    const liveIds = new Set(((live.parts.measurements && live.parts.measurements.records) || []).filter(isObj).map((r) => String(r.id)));
    const replace = new Set(info.fromB.filter((id) => liveIds.has(id)));
    if (MS && replace.size) MS.applyRecords(MS.workspaceRecords().filter((w) => !replace.has(String(w.id))));
    c.draft = { ...merged, user: key };
    // All of the stored entry is in the session now: later changes to it are another tab's.
    c.ownBase.set(key, ownCopy(stored));
    c.changedAt = merged.changedAt;
    c.downloaded = !!merged.downloaded;
    c.previousReport = Array.isArray(merged.previousReport) ? merged.previousReport : [];
    c.restoring = true;
    try {
      for (const p of parts.values()) if (stored.parts && stored.parts[p.name] !== undefined && !heldOf(p) && !keepLive.has(p.name)) restorePart(p);
    } finally {
      c.restoring = false;
    }
    notify();
    // What is only on its way was not unsaved.
    const sent = new Set(Array.isArray(stored.clean) ? stored.clean : []);
    return {
      measurements: sent.has("measurements") ? 0 : info.fromB.length,
      keyImages: keepLive.has("keyImages") || sent.has("keyImages") ? 0 : info.keyImages,
      report: keepLive.has("report") || sent.has("report") ? false : info.report,
      reportKept: keepLive.has("report") ? false : info.reportKept,
    };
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

  // The counters of a record that this viewer changed once more; `from`: the stored object that it changed; `id`: the measurement, whose
  // versions are counted each by itself (a change of one of them is none of another).
  const bumped = (rev, from, id) => {
    const who = id === undefined ? ctx.tab : `${ctx.tab}/${id}`;
    return { ...(rev || {}), ...(from ? { [id === undefined ? from : Versions.storedIn(id, from)]: 1 } : {}), [who]: ((rev || {})[who] || 0) + 1 };
  };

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
      // Unknown: counted as clean for the badge, but `error` lets a user change (and the draft) treat it as not clean.
      return { savable: 0, unsavable: 0, error: true };
    }
  }

  // Unsaved and savable, failing closed: a part whose dirty() throws counts as dirty (a user change never resets it).
  const savableOrUnknown = (p) => {
    const d = dirtyOf(p);
    return !!(d.savable || d.error);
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
    return { ...d, savable: d.savable + failedSent(ctx, [p.name]).reduce((n, item) => n + failedCount(item), 0) };
  }

  function skippedOf(p) {
    if (typeof p.skipped !== "function") return [];
    try {
      return (p.skipped() || []).map((s) => ({ ...s, part: p.name }));
    } catch (error) {
      return [];
    }
  }

  // What a record looked like when it was built into an object: an edit during the save keeps it unsaved.
  const recordSig = (r) => JSON.stringify([r.type, r.points, r.text, r.sopUid, r.seriesUid, r.frameIndex, r.cal, r.space]);

  // What the user's own objects in the study say they replace: Map(sop -> [the sops that name it]).
  function replacedIn(metadata, user) {
    const O = objectsApi();
    return metadata && user && O && typeof O.replacedOwn === "function" ? O.replacedOwn(metadata, user) : new Map();
  }

  // The save that an object is of (several, for a series split into presentation groups).
  const saveIdOf = (o) => (o.records && typeof o.records.saveId === "string" && o.records.saveId) || o.sop;

  function measurementPart() {
    // Each own record's counters (record-versions.js) and last change (ms), for the record-by-record draft merge: a change is found by
    // comparing its signature with the last one seen (a stored record first seen is not a change; a new one is).
    const recSigs = new Map();
    const recTimes = new Map();
    const revs = new Map();
    const gone = new Map(); // record id -> {rev, at, drafted}: deleted in this session; drafted: a draft had it as unsaved
    const drafted = new Set();
    const stampRecords = (MS) => {
      const now = Date.now();
      for (const r of MS.ownRecords()) {
        const id = String(r.id);
        const sig = recordSig(r);
        if (recSigs.get(id) === sig) continue;
        if (recSigs.has(id) || !r.gsps) {
          recTimes.set(id, now);
          const root = Versions.rootOf(id);
          revs.set(id, bumped(Versions.join(revs.get(id), (gone.get(root) || {}).rev), r.was, id));
          gone.delete(root);
        }
        recSigs.set(id, sig);
      }
      for (const [given, { was }] of typeof MS.takeRemoved === "function" ? MS.takeRemoved() : []) {
        const id = String(given);
        const root = Versions.rootOf(id);
        const before = gone.get(root);
        gone.set(root, { rev: Versions.join(before && before.rev, bumped(revs.get(id), was, id)), at: now, drafted: drafted.has(id) || !!(before && before.drafted) });
        for (const map of [recSigs, recTimes, revs]) map.delete(id);
      }
    };
    // What this session stored, per user: Map(sop -> {sop, set, records}), and what that replaced. It counts as stored whether or not
    // the study's metadata lists it (a host source without addObjects never does), until another object names it: so a save is clean
    // afterwards, and the next one supersedes it.
    const session = new Map(); // user -> {stored: Map(sop -> object), replaced: Set(sop)}
    const sessionOf = (user) => {
      if (!session.has(user)) session.set(user, { stored: new Map(), replaced: new Set() });
      return session.get(user);
    };
    const carry = new Map(); // user -> Map(image series -> [old SOPs a failed group object left current])
    // The record ids each carried old object holds (old SOP -> ids): a carried object whose records span groups stays
    // spanning on the next save (superseded only once every group holding them is stored), not given to one group.
    const carryIds = new Map(); // user -> Map(old SOP -> [record ids])
    // The user's objects in force: the study's, and this session's that it doesn't list. One that the reader hasn't seen (just listed,
    // and not read yet) is left out: no save replaces what was never shown.
    function current(metadata, user) {
      if (!user) return [];
      const MS = measurementSave();
      const mine = sessionOf(user);
      const replaced = replacedIn(metadata, user);
      const shown = new Map((typeof MS.studyRecords === "function" ? MS.studyRecords() : MS.ownRecords()).map((r) => [String(r.id), r.gsps]));
      const seen = (o) => ctx.knownSops.has(o.sop) || mine.stored.has(o.sop) ||
        ((o.records && o.records.measurements) || []).filter(isObj).every((m) => shown.get(String(m.id)) === o.sop || shown.get(Versions.versionId(m.id, o.sop)) === o.sop);
      const listed = (metadata ? objectsApi().ownInForce(metadata, user, "gsps:") : []).filter((o) => !mine.replaced.has(o.sop) && seen(o));
      const have = new Set(listed.map((o) => o.sop));
      return [...listed, ...[...mine.stored.values()].filter((o) => !have.has(o.sop) && !mine.replaced.has(o.sop) && !replaced.has(o.sop))];
    }
    function planNow(metadata, user) {
      const MS = measurementSave();
      const O = objectsApi();
      const index = MS.sopIndex(metadata);
      const metadataFor = (sop) => index.get(sop) || null;
      const latest = current(metadata, user);
      const own = MS.ownRecords();
      // One of two versions that the study had by one id has an id of its own here.
      const byId = new Map(own.map((r) => [String(r.id), r]));
      const idsIn = (o) => ({ ...o, ids: o.ids.map((id) => {
        const version = byId.get(Versions.versionId(id, o.sop));
        return version && version.gsps === o.sop ? String(version.id) : id;
      }) });
      // Old objects a partly failed save did not replace (their group's object failed): superseded by the next save.
      const idsOf = carryIds.get(user) || new Map();
      const carried = [...((carry.get(user) || new Map()).entries())].flatMap(([series, sops]) => sops.map((sop) => ({ sop, series, ids: idsOf.get(sop) || [], images: [] })));
      const storedOwn = [...MS.storedOwnFrom(latest, { metadataFor }).map(idsIn), ...carried];
      // A record of the user's own stored GSPS that is still read-only in the store (hydrated before the user was known)
      // is the user's: it counts as present, so it is never dropped from a supersede nor taken for a delete.
      const ownIds = new Set(byId.keys());
      const storedIds = new Set(storedOwn.flatMap((o) => o.ids));
      const misattributed = (typeof MS.studyRecords === "function" ? MS.studyRecords() : [])
        .filter((r) => r.readOnly && storedIds.has(String(r.id)) && !ownIds.has(String(r.id)) && (!r.owner || String(r.owner).toLowerCase() === user))
        .map((r) => ({ ...r, readOnly: false }));
      const p = MS.planSeriesSave([...own, ...misattributed], storedOwn, { metadataFor, skip: O.measurementGspsSkip });
      // Which records each old object holds: a series split into presentation groups supersedes per group (gsps.js).
      for (const [series, entry] of Object.entries(p.plan)) {
        entry.supersedesIds = {};
        for (const o of storedOwn) if (o.series === series) entry.supersedesIds[o.sop] = [...new Set([...(entry.supersedesIds[o.sop] || []), ...o.ids])];
        // All that is on its way for this series, whatever it was made from: a deletion, or an object that the study's newest one
        // doesn't know.
        for (const item of sentSet(user, `gsps:${series}`)) {
          if (entry.supersedesSops.includes(item.sop)) continue;
          entry.supersedesSops.push(item.sop);
          entry.supersedesIds[item.sop] = item.ids;
        }
        // What an object on its way replaced, with the records of that one.
        entry.supersedesSops = withHidden(entry.supersedesSops, (hidden, by) => {
          entry.supersedesIds[hidden] = entry.supersedesIds[by] || [];
        });
      }
      return p;
    }
    return {
      name: "measurements",
      dirty() {
        const p = planNow(currentMetadata(), ctx.me);
        return { savable: p.pending, unsavable: p.unsavable.length };
      },
      skipped() {
        return planNow(currentMetadata(), ctx.me).unsavable;
      },
      build(c) {
        const MS = measurementSave();
        const p = planNow(c.metadata, c.user);
        const built = objectsApi().planMeasurementGsps({ facts: c.facts, metadata: c.metadata, saveId: c.saveId, plan: p.plan, by: c.by, user: c.user, now: c.now });
        const sigs = new Map(MS.ownRecords().map((r) => [String(r.id), recordSig(r)]));
        const madeOf = (o) => {
          const marker = markerJson(o) || {};
          return { sop: o.sopInstanceUid, series: o.imageSeriesUid, ids: recordIds(o), records: recordsJson(o), empty: !!marker.empty, supersedes: Array.isArray(marker.supersedes) ? marker.supersedes : [] };
        };
        const made = built.objects.map(madeOf);
        // Old objects a deferred group left current (their records' other groups were not all stored): carried.
        const keptBySeries = new Map();
        const later = Array.isArray(built.later) ? built.later : [];
        const deferred = (stored) => later.map((fn) => {
          const { object, kept } = fn(stored);
          made.push(madeOf(object));
          if (kept.length) keptBySeries.set(object.imageSeriesUid, kept);
          return object;
        });
        return {
          objects: built.objects,
          skipped: [...p.unsavable, ...built.skipped],
          // A series' group whose marker supersedes an old object spanning several groups: built once the others were
          // stored (gsps.js planMeasurementGsps `later`), and stored in a second call; for a sink that stores all or
          // nothing (a download), built once the others were encoded, and stored in the same call.
          more: later.length ? deferred : undefined,
          onStored(result) {
            const stored = new Set(result.stored);
            const seriesStored = new Set(made.filter((m) => stored.has(m.sop)).map((m) => m.series));
            const own = new Map(MS.ownRecords().map((r) => [String(r.id), r]));
            const map = {};
            for (const [id, r] of own) map[id] = r.gsps || null;
            for (const m of made) {
              if (stored.has(m.sop) && ctx) ctx.knownSops.add(m.sop);
              for (const id of m.ids) {
                const r = own.get(id);
                if (!r || recordSig(r) !== sigs.get(id)) continue; // deleted or edited meanwhile
                if (stored.has(m.sop)) map[id] = m.sop;
                // Failed while another object of its series was stored: that save is the series' newest, so the record is
                // unsaved (kept in the draft); its old object is left current (not superseded) until the next save.
                else if (seriesStored.has(m.series)) map[id] = null;
              }
            }
            MS.applyStored(map, c.user);
            // What this session stored and replaced, and the old objects a failed group left current.
            if (!carry.has(c.user)) carry.set(c.user, new Map());
            if (!carryIds.has(c.user)) carryIds.set(c.user, new Map());
            const mine = sessionOf(c.user);
            const left = carry.get(c.user);
            const leftIds = carryIds.get(c.user);
            for (const m of made) {
              if (!stored.has(m.sop)) continue;
              for (const sop of m.supersedes) mine.replaced.add(sop);
              if (!m.empty) mine.stored.set(m.sop, { sop: m.sop, set: `gsps:${m.series}`, records: m.records });
            }
            for (const series of seriesStored) {
              const replaced = new Set(made.filter((m) => m.series === series && stored.has(m.sop)).flatMap((m) => m.supersedes));
              const current = [...made.filter((m) => m.series === series && !stored.has(m.sop)).flatMap((m) => m.supersedes), ...(keptBySeries.get(series) || [])].filter((sop) => !replaced.has(sop));
              const idsBySop = (p.plan[series] && p.plan[series].supersedesIds) || {};
              for (const sop of replaced) leftIds.delete(sop);
              for (const sop of current) if (Array.isArray(idsBySop[sop]) && idsBySop[sop].length) leftIds.set(sop, idsBySop[sop].map(String));
              if (current.length) left.set(series, [...new Set(current)]);
              else left.delete(series);
            }
          },
        };
      },
      draft() {
        const MS = measurementSave();
        stampRecords(MS);
        const gsps = {};
        const changedAt = {};
        const rev = {};
        for (const r of MS.ownRecords()) {
          if (r.gsps) gsps[r.id] = r.gsps;
          else drafted.add(String(r.id));
          if (recTimes.has(String(r.id))) changedAt[r.id] = recTimes.get(String(r.id));
          if (nonEmpty(revs.get(String(r.id)))) rev[r.id] = revs.get(String(r.id));
        }
        const known = new Set(ctx.knownSops);
        for (const sop of Object.values(gsps)) known.add(sop);
        const left = carry.get(ctx.me);
        const leftIds = carryIds.get(ctx.me);
        return {
          records: MS.workspaceRecords(), gsps, knownSops: [...known], changedAt, ...(nonEmpty(rev) ? { rev } : {}),
          ...(left && left.size ? { carry: Object.fromEntries(left) } : {}),
          ...(left && left.size && leftIds && leftIds.size ? { carryIds: Object.fromEntries(leftIds) } : {}),
        };
      },
      // What the user deleted in this session, for the draft: Map(record id -> {rev, at, drafted}).
      gone() {
        stampRecords(measurementSave());
        return gone;
      },
      onUser(key, previous) {
        if (!previous) return;
        gone.clear();
        drafted.clear();
      },
      // How many saves the user's measurements of one series are in, what an incomplete save left aside: {n, sops}.
      several() {
        const left = new Set([...(carry.get(ctx.me) || new Map()).values()].flat());
        const bySeries = new Map();
        for (const o of current(currentMetadata(), ctx.me)) if (!left.has(o.sop)) bySeries.set(o.set, [...(bySeries.get(o.set) || []), o]);
        const beside = [...bySeries.values()].filter((list) => new Set(list.map(saveIdOf)).size > 1).flat();
        return { n: new Set(beside.map(saveIdOf)).size, sops: beside.map((o) => o.sop) };
      },
      // Another tab's later version of what is as it was when this tab's draft was written, and what another tab deleted of it: taken
      // over. written: this tab's own part of that draft; part, forgotten: what the draft has now. -> {changed, deleted}
      takeNewer(written, part, forgotten) {
        const MS = measurementSave();
        const was = new Map((written.records || []).map((r) => [String(r.id), r]));
        const now = new Map((isObj(part) && Array.isArray(part.records) ? part.records : []).map((r) => [String(r.id), r]));
        const sigOf = (m) => {
          const r = MS.recordFromWorkspace(m, ctx.studyUid);
          return r ? recordSig(r) : "";
        };
        const out = { changed: 0, deleted: 0 };
        const take = new Map();
        stampRecords(MS);
        for (const r of MS.ownRecords()) {
          const id = String(r.id);
          const rev = revs.get(id) || {};
          if (r.gsps || !was.has(id) || JSON.stringify(rev) !== JSON.stringify((written.rev || {})[id] || {})) continue;
          const other = now.get(id);
          if (!other) {
            if (!Versions.isGone(forgotten, { id, rev, at: recTimes.get(id) })) continue;
            take.set(r.id, null);
            for (const map of [recSigs, recTimes, revs]) map.delete(id);
            out.deleted += 1;
            continue;
          }
          const otherRev = (part.rev || {})[id];
          if (sigOf(other) !== sigOf(was.get(id))) {
            const { id: _, ...fields } = MS.recordFromWorkspace(other, ctx.studyUid); // eslint-disable-line no-unused-vars
            take.set(r.id, { ...fields, gsps: (part.gsps || {})[id] || null });
            out.changed += 1;
          }
          if (nonEmpty(otherRev)) revs.set(id, otherRev);
          if (Number.isFinite((part.changedAt || {})[id])) recTimes.set(id, part.changedAt[id]);
        }
        MS.replaceOwn(take);
        for (const r of MS.ownRecords()) if (take.get(r.id)) recSigs.set(String(r.id), recordSig(r));
        return out;
      },
      // An object of an earlier session that is on its way counts as stored by this one. Records that are as they are in it are
      // saved: the draft may have been written before the sink had answered.
      sent(item) {
        const mine = sessionOf(item.user);
        for (const sop of item.supersedes) mine.replaced.add(sop);
        if (!item.marker.empty) mine.stored.set(item.sop, { sop: item.sop, set: item.marker.set, records: item.records });
        ctx.knownSops.add(item.sop);
        const MS = measurementSave();
        const sigOf = (m) => {
          const r = m && MS.recordFromWorkspace(m, ctx.studyUid);
          return r ? recordSig(r) : "";
        };
        const inIt = new Map((item.records && Array.isArray(item.records.measurements) ? item.records.measurements : []).filter(isObj).map((m) => [String(m.id), m]));
        const own = MS.ownRecords();
        const same = new Set(own.filter((r) => !r.gsps && inIt.has(String(r.id)) && sigOf(MS.toWorkspaceRecord(r)) === sigOf(inIt.get(String(r.id)))).map((r) => r.id));
        if (same.size) MS.applyStored(Object.fromEntries(own.map((r) => [r.id, same.has(r.id) ? item.sop : r.gsps || null])), item.user);
      },
      // Saved records whose object the user replaced on another computer: as they are in the object that did; gone when that
      // hasn't got them. What was changed here since isn't touched.
      hydrate(metadata) {
        const MS = measurementSave();
        const replaced = replacedIn(metadata, ctx.me);
        const stale = MS.ownRecords().filter((r) => r.gsps && replaced.has(r.gsps));
        if (!metadata || !ctx.me || !stale.length) return;
        const fresh = new Map(MS.storedRecords(metadata, ctx.me, (sop) => ctx.knownSops.has(sop)).filter((v) => v.record.owner === ctx.me).map((v) => [String(v.record.id), v.record]));
        const take = new Map();
        for (const r of stale) {
          const id = String(r.id);
          const here = [...sessionOf(ctx.me).stored.values()].find((o) => !sessionOf(ctx.me).replaced.has(o.sop) && !replaced.has(o.sop) && ((o.records || {}).measurements || []).some((m) => isObj(m) && String(m.id) === id));
          take.set(r.id, fresh.get(id) || (here ? { gsps: here.sop } : null));
          for (const map of [recSigs, recTimes, revs]) map.delete(id);
        }
        MS.replaceOwn(take);
        for (const r of MS.ownRecords()) if (take.has(r.id)) recSigs.set(String(r.id), recordSig(r));
        scheduleDraft();
      },
      restore(d) {
        if (!isObj(d)) return;
        const MS = measurementSave();
        MS.applyRecords(Array.isArray(d.records) ? d.records : []);
        if (isObj(d.gsps)) MS.applyStored(d.gsps);
        // Each record's own change time, as the draft has it; what is restored now is not a change.
        if (isObj(d.changedAt)) for (const [id, t] of Object.entries(d.changedAt)) if (Number.isFinite(t)) recTimes.set(String(id), t);
        for (const r of MS.ownRecords()) {
          const id = String(r.id);
          recSigs.set(id, recordSig(r));
          if (isObj(d.rev) && isObj(d.rev[id])) revs.set(id, d.rev[id]);
          else if (!isObj(d.rev) && isObj(d.changedAt) && Number.isFinite(d.changedAt[id])) revs.set(id, { time: d.changedAt[id] });
          if (!r.gsps) drafted.add(id);
        }
        for (const sop of Array.isArray(d.knownSops) ? d.knownSops : []) if (typeof sop === "string") ctx.knownSops.add(sop);
        // The draft's user's old objects still to supersede.
        const owner = String((ctx.draft && ctx.draft.user) || ctx.me || "").toLowerCase();
        if (owner && isObj(d.carry)) {
          const left = new Map();
          for (const [series, sops] of Object.entries(d.carry)) if (Array.isArray(sops)) left.set(series, sops.filter((x) => typeof x === "string"));
          carry.set(owner, left);
          const ids = new Map();
          if (isObj(d.carryIds)) for (const [sop, list] of Object.entries(d.carryIds)) if (Array.isArray(list)) ids.set(sop, list.map(String));
          carryIds.set(owner, ids);
        }
      },
    };
  }

  const KOS_CLASS = "1.2.840.10008.5.1.4.1.1.88.59";
  const DEFAULT_KOS_TITLE = "113000";

  // Key images as one KOS per save. Dirty: the key images that can be written (those the study has) or the title differ from
  // the user's newest stored KOS (or from what this session stored last, until the study's metadata shows it). An empty set
  // over an earlier own KOS is a change too: a tombstone replaces it. Only the user's own KOS is ever read or superseded.
  // "201 key images, more than 200: ..." when the list is over the KOS limit, else "".
  function kiOverText(n) {
    const KI = keyImagesApi();
    if (KI && typeof KI.overText === "function") return KI.overText(n);
    return n > 200 ? `${n} key images, more than 200: remove ${n - 200} to save them (a save is refused until there are at most 200)` : "";
  }
  const kiOverNow = () => {
    const KI = parts.has("keyImages") ? keyImagesApi() : null;
    return KI ? kiOverText(KI.items().length) : "";
  };

  function keyImagesPart() {
    let stored = null; // what this session stored last: {sop, savedAt, keys: Set, title, empty, supersedes}
    let loaded = false; // the study's own key images were read (or a draft stands for them): an empty list then means "cleared"
    // The title code that counts: one the Key images menu offers, else the default (a stored title outside it reads as the default
    // on both sides, so it is no change).
    const titleOf = (t) => {
      const n = t && keyImagesApi().noteTitle(t.value);
      return n ? n.value : DEFAULT_KOS_TITLE;
    };
    // Counters per key image and of the title (record-versions.js), and what was deleted in this session. settled: the list and the
    // title as they were when last looked at: what is other since is the user's change.
    const revs = new Map();
    const gone = new Map(); // key -> {rev, at, drafted}
    const drafted = new Set();
    let titleRev = {};
    let settled = { keys: new Set(), title: DEFAULT_KOS_TITLE };
    const look = () => ({ keys: new Set(keyImagesApi().items().map(kiKey)), title: titleOf(keyImagesApi().title()) });
    function note() {
      const now = look();
      for (const k of now.keys) {
        if (settled.keys.has(k)) continue;
        revs.set(k, bumped(Versions.join(revs.get(k), (gone.get(k) || {}).rev)));
        gone.delete(k);
      }
      for (const k of settled.keys) {
        if (now.keys.has(k)) continue;
        gone.set(k, { rev: bumped(revs.get(k)), at: Date.now(), drafted: drafted.has(k) });
        revs.delete(k);
      }
      if (now.title !== settled.title) titleRev = bumped(titleRev);
      settled = now;
    }
    // The list was brought in step with something: no change of the user's. base: the KOS that it is from.
    function settle(base) {
      settled = look();
      for (const k of [...revs.keys()]) if (!settled.keys.has(k)) revs.delete(k);
      if (base && !base.empty) for (const k of settled.keys) if (base.keys.has(k) && !revs.has(k)) revs.set(k, { [base.sop]: 1 });
    }
    const known = new Set(); // the KOS that the list was in step with or that the reader was told of: the next save replaces them

    // The newest own KOS this list was last in step with (its sop, and what it said), so that a KOS that turns up later, saved
    // from another tab, is told from the user clearing the list. A restored draft names the KOS it was made against; the
    // draft's list is the user's work, never "in step".
    let knownSop = null;
    let priorBase = null;
    let draftPending = false;
    let asSent = null; // what a draft had only as it was sent (listSig): until it is touched, the study's newer one counts
    const listSig = () => JSON.stringify([keyImagesApi().items().map(kiKey), titleOf(keyImagesApi().title())]);
    const live = (metadata, user) => (stored && !replacedIn(metadata, user).has(stored.sop) ? stored : null);
    const keysOf = (groups) => new Set(groups.flatMap((g) => (g.frames.length ? g.frames.map((f) => `${g.sop}:${f}`) : [`${g.sop}:0`])));
    const same = (a, b) => a.size === b.size && [...a].every((k) => b.has(k));

    // The user's newest KOS in force as the baseline: the study's, or what this session stored last. That one cleared the list, and the
    // study has another that it didn't name: that one counts.
    const own = (metadata, user) => inForce(metadata, user, "kos", stored);
    function baseline(metadata, user) {
      const KI = keyImagesApi();
      const newest = newestOf(own(metadata, user));
      const found = newest ? KI.fromMetadata(metadata, user, { latestOwn: () => [newest] }) : null;
      const fromStudy = found ? { sop: found.kosSop, savedAt: savedAtOf(newest), keys: new Set(found.items.map(KI.refKey)), title: titleOf(found.title), found } : null;
      const here = live(metadata, user);
      if (here && (!fromStudy || fromStudy.sop === here.sop || (!here.empty && here.savedAt > fromStudy.savedAt))) return here;
      return fromStudy;
    }

    function resolve(metadata, items) {
      return objectsApi().resolveKosReferences(metadata, items, { studyUid: ctx.studyUid });
    }

    function isDirty(metadata, user) {
      const KI = keyImagesApi();
      const items = KI.items();
      if (!metadata || (!loaded && !items.length)) return items.length > 0;
      const keys = keysOf(resolve(metadata, items).groups);
      const base = baseline(metadata, user);
      if (!keys.size) return !!base && !base.empty;
      if (base && mustBuildAgain(base.sop)) return true;
      return !base || base.empty || !same(keys, base.keys) || titleOf(KI.title()) !== base.title;
    }

    const listMatches = (base) => {
      const KI = keyImagesApi();
      const keys = keysOf(resolve(currentMetadata() || {}, KI.items()).groups);
      return base ? !base.empty && same(keys, base.keys) && titleOf(KI.title()) === base.title : !keys.size;
    };
    const tick = (KI, found) => KI.setStored(Object.fromEntries(KI.items().filter((r) => found.keys.has(KI.refKey(r))).map((r) => [KI.refKey(r), found.sop])));

    // Brings the list in step with the user's newest own KOS when that is one it did not know (the first read, a name given
    // late, or another tab's save; drafts are per study and shared by every tab). An unchanged list is replaced by it; a list
    // with changes of its own gets its key images added, so saving never supersedes or tombstones a KOS the list didn't know.
    function sync(metadata, key) {
      if (!metadata || !key) return;
      const KI = keyImagesApi();
      note();
      const list = own(metadata, key);
      const base = baseline(metadata, key);
      const baseSop = base ? base.sop : null;
      const here = live(metadata, key);
      // Still in force, and the list has been in step with the other one too (a draft that two tabs wrote).
      const passed = known.has(baseSop) && !!knownSop && (list.some((o) => o.sop === knownSop) || (!!here && here.sop === knownSop));
      const news = baseSop !== knownSop && !passed;
      const before = knownSop;
      for (const o of list) known.add(o.sop);
      if (!news) {
        if (base && !base.empty) tick(KI, base);
        draftPending = false;
        return;
      }
      const clean = asSent !== null ? asSent === listSig() : !draftPending && listMatches(priorBase);
      draftPending = false;
      asSent = null;
      const found = base && base.found;
      // On its way, and the newer list doesn't know it: both.
      const beside = !!found && !!before && ctx.out.has(before) && !replacedIn(metadata, key).has(before);
      if (clean && !beside) {
        KI.setItems(found ? found.items : []);
        KI.setStored(found ? Object.fromEntries(found.items.map((r) => [KI.refKey(r), found.kosSop])) : {});
        if (found && found.title) KI.setTitle(found.title);
        titleRev = found ? { [found.kosSop]: 1 } : {};
        revs.clear();
      } else if (found) {
        const have = new Set(found.items.map(KI.refKey));
        KI.setItems([...found.items, ...KI.items().filter((r) => !have.has(KI.refKey(r)))]);
        KI.setStored(Object.fromEntries(found.items.map((r) => [KI.refKey(r), found.kosSop])));
        scheduleDraft();
      }
      settle(base);
      knownSop = baseSop;
      priorBase = base && !base.empty ? base : null;
    }

    return {
      name: "keyImages",
      dirty() {
        const metadata = currentMetadata();
        // The references that can't be written are reported, so the badge is never silently 0 for them.
        const unsavable = metadata ? resolve(metadata, keyImagesApi().items()).skipped.length : 0;
        return { savable: isDirty(metadata, ctx.me) ? 1 : 0, unsavable };
      },
      skipped() {
        const metadata = currentMetadata();
        return metadata ? resolve(metadata, keyImagesApi().items()).skipped : [];
      },
      build(c) {
        const KI = keyImagesApi();
        const O = objectsApi();
        const items = KI.items();
        // Over the limit (a merge kept every item): refused until the list is at most the limit, nothing dropped.
        const over = kiOverText(items.length);
        if (over) throw new Error(over);
        const { groups, skipped } = resolve(c.metadata, items);
        // Every one in force that the reader has seen or was told of.
        const before = own(c.metadata, c.user).filter((o) => known.has(o.sop));
        // This session's last KOS is superseded too, whether or not the study's metadata lists it (a host source without
        // addObjects): else each save would leave another current KOS.
        const last = stored && stored.sop ? stored : null;
        const supersedes = withHidden([...before.map((o) => o.sop), ...(last ? [last.sop] : []), ...sentSet(c.user, "kos").map((item) => item.sop)]);
        const title = KI.title();
        const common = { facts: c.facts, metadata: c.metadata, title, by: c.by, user: c.user, supersedes, now: c.now };
        const tombstoned = [...before.map((o) => ({ sop: o.sop, sopClass: KOS_CLASS })), ...(last && !last.empty && last.series && !before.some((o) => o.sop === last.sop) ? [{ sop: last.sop, sopClass: KOS_CLASS, series: last.series }] : [])];
        let built = null;
        if (groups.length) built = O.buildKos({ ...common, references: items });
        else if (tombstoned.length) built = O.buildKos({ ...common, references: [], extraSeries: tombstoned });
        if (!built) return { objects: [], skipped };
        const inKos = new Set(groups.map((g) => g.sop));
        const keys = keysOf(groups);
        const tickKeys = items.filter((r) => inKos.has(r.sop)).map(KI.refKey);
        return {
          objects: [built],
          skipped,
          kept: { [built.sopInstanceUid]: { keys: [...keys], title: titleOf(title) } },
          onStored(result) {
            if (!result.stored.includes(built.sopInstanceUid)) return;
            note();
            knownSop = built.sopInstanceUid;
            stored = { sop: built.sopInstanceUid, series: built.seriesInstanceUid, savedAt: c.now.toISOString(), keys, title: titleOf(title), empty: !groups.length, supersedes };
            for (const k of keys) if (revs.has(k)) revs.set(k, { ...revs.get(k), [stored.sop]: 1 });
            priorBase = stored.empty ? null : stored;
            KI.setStored(Object.fromEntries(tickKeys.map((k) => [k, built.sopInstanceUid])));
          },
        };
      },
      // As measurements: the KOS of an earlier session that is on its way is the last one stored.
      sent(item) {
        if (!item.kept || !Array.isArray(item.kept.keys) || !laterSent(stored, item)) return;
        const supersedes = [...new Set([...item.supersedes, ...((stored && stored.supersedes) || [])])];
        stored = { sop: item.sop, series: item.series, savedAt: savedAtOf(item), keys: new Set(item.kept.keys), title: item.kept.title, empty: !!item.marker.empty, supersedes };
        // The draft may have been written before the sink had answered.
        if (knownSop === null || item.supersedes.includes(knownSop)) knownSop = item.sop;
      },
      gone() {
        note();
        return gone;
      },
      // How many are in force: {n, sops}. Only the newest is shown.
      several() {
        const here = live(currentMetadata(), ctx.me);
        const sops = own(currentMetadata(), ctx.me).map((o) => o.sop);
        if (here && !here.empty && !sops.includes(here.sop)) sops.push(here.sop);
        return { n: sops.length, sops };
      },
      // As for measurements: key images of a draft that another tab has deleted.
      takeNewer(written, part, forgotten) {
        const KI = keyImagesApi();
        note();
        const was = new Set((written.items || []).map(kiKey));
        const now = new Set((isObj(part) && Array.isArray(part.items) ? part.items : []).map(kiKey));
        const base = baseline(currentMetadata(), ctx.me);
        const dropped = new Set([...settled.keys].filter((k) => was.has(k) && !now.has(k) && !(base && !base.empty && base.keys.has(k)) && Versions.isGone(forgotten, { id: k, rev: revs.get(k) || {} })));
        if (dropped.size) {
          KI.setItems(KI.items().filter((r) => !dropped.has(kiKey(r))));
          settle(null);
        }
        return { changed: 0, deleted: dropped.size };
      },
      draft() {
        const KI = keyImagesApi();
        const base = baseline(currentMetadata(), ctx.me);
        note();
        for (const k of settled.keys) if (!(base && !base.empty && base.keys.has(k))) drafted.add(k);
        const rev = Object.fromEntries([...revs].filter(([k, r]) => settled.keys.has(k) && nonEmpty(r)));
        return {
          items: KI.items(), title: KI.title(), base: base ? base.sop : null,
          ...(known.size ? { known: [...known] } : {}), ...(nonEmpty(rev) ? { rev } : {}), ...(nonEmpty(titleRev) ? { titleRev } : {}),
        };
      },
      restore(d, { clean = false } = {}) {
        if (!isObj(d)) return;
        const KI = keyImagesApi();
        loaded = true;
        note(); // what the user deleted in this session stays so
        knownSop = typeof d.base === "string" ? d.base : null;
        for (const sop of Array.isArray(d.known) ? d.known : []) if (typeof sop === "string") known.add(sop);
        if (knownSop) known.add(knownSop);
        draftPending = true;
        KI.setItems(Array.isArray(d.items) ? d.items : []);
        if (isObj(d.title)) KI.setTitle(d.title);
        asSent = clean ? listSig() : null;
        settle(null);
        for (const [k, rev] of Object.entries(isObj(d.rev) ? d.rev : {})) if (settled.keys.has(k) && isObj(rev)) revs.set(k, rev);
        for (const k of settled.keys) drafted.add(k);
        titleRev = isObj(d.titleRev) ? d.titleRev : {};
      },
      // The study's metadata is (re)loaded: the stored KOS is the user's key images, unless they have changes of their own.
      hydrate(metadata) {
        const KI = keyImagesApi();
        if (!metadata) return;
        loaded = true;
        sync(metadata, ctx.me);
        if (!KI.title()) KI.setTitle({ value: DEFAULT_KOS_TITLE });
      },
      // Held for another user (see becomeUser): the panel says whose they are and offers Discard held work.
      onHeld(hold) {
        const KI = keyImagesApi();
        if (KI && typeof KI.setHeld === "function") KI.setHeld(hold ? { name: hold.name, discard: () => discardHeld(["keyImages"]) } : null);
      },
      // The user became known (or changed). Their own stored key images join the list, never another user's.
      onUser(key, previous) {
        const KI = keyImagesApi();
        const metadata = currentMetadata();
        if (previous) {
          // The previous user's list (kept in their own draft entry) leaves: the new user's stored one comes in.
          stored = null;
          knownSop = null;
          priorBase = null;
          for (const kept of [revs, gone, drafted, known]) kept.clear();
          titleRev = {};
          KI.setItems([]);
          KI.setStored({});
          settle(null);
          draftPending = false;
          asSent = null;
          if (!metadata) return;
          sync(metadata, key);
          return;
        }
        if (!metadata) return; // hydrate() reads them once the study is loaded
        sync(metadata, key);
        if (!KI.title()) KI.setTitle({ value: DEFAULT_KOS_TITLE });
      },
    };
  }

  // The report (the Report tab, src/viewer/report-tab.js) as one Comprehensive SR per save. `view` is the tab:
  //   fields() -> {findings, impression, measurementIds: string[], chosen: boolean}   chosen: the ticked measurements were
  //     chosen (by the user, a stored report or a draft), not the default (the user's own)
  //   fill(record | null)   shows {findings, impression, measurementIds | null (the default)}; null: an empty report
  //   measurements(ids, metadata) -> request measurements (DVObjects.buildReportSr)
  //   refresh()   redraws the tab's saved state
  //   wantsPdf() -> boolean   "Also save a PDF" is ticked (optional; the PDF is made only when the sink can store one)
  //   setPdf(boolean)         ticks or unticks it (optional; a restored draft)
  // Dirty: the text or the ticked measurements differ from the user's newest stored report (or from what this session
  // stored last, until the study's metadata shows it); with none stored, any text or a chosen measurement. The fields are
  // filled from the stored report when the study is (re)loaded, unless they hold changes of their own or a draft.
  // PDF: with "Also save a PDF" ticked, the save also stores the report as an Encapsulated PDF (DVObjects.renderReportPdf,
  // buildEncapsulatedPdf), superseding the user's previous report PDF (marker set "pdf") as the SR does the previous SR.
  // Unticked, the SR's own marker supersedes the user's current report PDF (and this session's last one): a PDF older than
  // the newest report would misrepresent it (the file stays; it is only hidden).
  // The SR and its PDF go out in one sink.store (one download, one zip, for a DownloadSink), so their order can't be relied
  // on: when the SR fails to store and the PDF is stored, that PDF names an SR that isn't there and has superseded the
  // previous PDF. It is short-lived: the report stays dirty (its SR is still the old one) and the next save supersedes that
  // PDF too (it is this session's last PDF), with or without a new one. Storing the PDF only after its SR would need a
  // second store, so a second download.
  // The box's state is kept in the draft (`pdf`).
  // Ticked, the report is also dirty while the user's newest PDF is not of their newest report; a save then makes only the
  // PDF (of the stored report) when the text and the ticks are unchanged.
  function reportPart(view) {
    let stored = null; // what this session stored last: {sop, series, savedAt, record, supersedes}
    let storedPdf = null; // the PDF this session stored last: {sop, sr: the SR it was made from, savedAt, supersedes}
    let rev = {}; // counters (record-versions.js): how often this report was changed, and which stored ones it was made from
    const known = new Set(); // the reports that the reader has seen or was told of: the next save replaces them
    let knownSop = null; // the newest own report the fields were last in step with
    let priorBase = null;
    let draftPending = false;
    let asSent = null; // as for key images: the fields as a draft had them, only as they were sent
    let editedAt = 0; // when the text, the ticks or the PDF choice last changed (ms), for the draft merge
    let lastSig = reportSig({});
    const pdfOf = () => typeof view.wantsPdf === "function" && !!view.wantsPdf();
    // The edit's signature: the report and the PDF choice.
    const editSig = () => JSON.stringify([reportSig(fields()), pdfOf()]);
    lastSig = JSON.stringify([lastSig, false]);
    const noteEdit = () => {
      const sig = editSig();
      if (sig !== lastSig) {
        editedAt = Date.now();
        rev = bumped(rev, knownSop);
      }
      lastSig = sig;
    };
    const str = (v) => (typeof v === "string" ? v : "");
    const recordOf = (r) => (isObj(r) && r.kind === "report"
      ? { findings: str(r.findings), impression: str(r.impression), measurementIds: (Array.isArray(r.measurementIds) ? r.measurementIds : []).map(String), savedAt: str(r.savedAt), by: str(r.by) }
      : null);
    const sameIds = (a, b) => a.length === b.length && a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));
    const ownReports = (metadata, user) => inForce(metadata, user, "sr", stored);
    const ownPdfs = (metadata, user) => inForce(metadata, user, "pdf", storedPdf).filter((o) => !(stored && stored.supersedes.includes(o.sop)));
    const wantsPdf = () => typeof view.wantsPdf === "function" && !!view.wantsPdf() && can("pdf");

    // The SR the user's newest PDF was made from: the metadata's, unless this session stored a newer one.
    function pdfSource(metadata, user) {
      const own = newestOf(ownPdfs(metadata, user));
      const fromStudy = own ? { sop: own.sop, sr: own.records && typeof own.records.sr === "string" ? own.records.sr : null, savedAt: String(own.marker.savedAt || "") } : null;
      if (storedPdf && !replacedIn(metadata, user).has(storedPdf.sop) && (!fromStudy || fromStudy.sop === storedPdf.sop || storedPdf.savedAt > fromStudy.savedAt)) return storedPdf;
      return fromStudy;
    }
    // Ticked, and the newest stored report has no PDF of its own yet.
    function pdfStale(metadata, user, base) {
      if (!base || !wantsPdf()) return false;
      const pdf = pdfSource(metadata, user);
      return !pdf || pdf.sr !== base.sop || mustBuildAgain(pdf.sop);
    }

    const pdfsBefore = (c, prior) => withHidden([...ownPdfs(c.metadata, c.user).map((o) => o.sop), ...(prior ? [prior.sop] : []), ...sentSet(c.user, "pdf").map((item) => item.sop)]);

    // The report as a PDF, encapsulated: supersedes the user's previous report PDF(s).
    function buildPdf(c, f, measurements, source) {
      const O = objectsApi();
      const prior = pdfSource(c.metadata, c.user);
      const supersedes = pdfsBefore(c, prior);
      const B = root.DVBranding;
      const branding = B && typeof B.current === "function" ? B.current() : undefined;
      const pdf = O.renderReportPdf({
        facts: c.facts, report: { findings: f.findings, impression: f.impression }, measurements, by: c.by || c.user,
        savedAt: c.now.toISOString(), branding, metadata: c.metadata,
      });
      return O.buildEncapsulatedPdf({ facts: c.facts, metadata: c.metadata, pdf, title: "Diagnostic Imaging Report", by: c.by, user: c.user, supersedes, source, now: c.now });
    }

    // The user's newest report: the metadata's, unless this session stored a newer one the metadata doesn't show.
    function baseline(metadata, user) {
      const own = newestOf(ownReports(metadata, user).filter((o) => recordOf(o.records)));
      const record = own ? recordOf(own.records) : null;
      const fromStudy = record ? { sop: own.sop, series: own.series, savedAt: String(own.marker.savedAt || ""), record } : null;
      const here = live(metadata, user);
      if (here && (!fromStudy || fromStudy.sop === here.sop || here.savedAt > fromStudy.savedAt)) return here;
      return fromStudy;
    }
    const live = (metadata, user) => (stored && !replacedIn(metadata, user).has(stored.sop) ? stored : null);

    function differs(f, base) {
      if (!base) return !!(f.findings.trim() || f.impression.trim() || (f.chosen && f.measurementIds.length));
      const r = base.record;
      return f.findings !== r.findings || f.impression !== r.impression || !sameIds(f.measurementIds, r.measurementIds);
    }

    function fields() {
      const f = view.fields() || {};
      return { findings: str(f.findings), impression: str(f.impression), measurementIds: (Array.isArray(f.measurementIds) ? f.measurementIds : []).map(String), chosen: !!f.chosen };
    }

    const refresh = () => {
      if (typeof view.refresh === "function") view.refresh();
    };

    // Brings the fields in step with the user's newest stored report when that is one they did not know (the first read, a
    // name given late, another tab's save). Fields without changes of their own (and no draft) take it.
    function sync(metadata, key) {
      if (!metadata || !key) return;
      noteEdit();
      const before = knownSop;
      const base = baseline(metadata, key);
      const baseSop = base ? base.sop : null;
      for (const o of ownReports(metadata, key)) known.add(o.sop);
      if (baseSop === knownSop) {
        draftPending = false;
        return;
      }
      const clean = asSent !== null ? asSent === editSig() : !draftPending && !differs(fields(), priorBase);
      draftPending = false;
      asSent = null;
      const beside = !!base && !!before && ctx.out.has(before) && !replacedIn(metadata, key).has(before);
      knownSop = baseSop;
      // On its way, and the newer report doesn't know it: the older text is kept beside it.
      const f = fields();
      if (clean && beside && (f.findings !== base.record.findings || f.impression !== base.record.impression)) {
        ctx.previousReport = [...ctx.previousReport, { findings: f.findings, impression: f.impression, changedAt: editedAt }];
        scheduleDraft();
      }
      if (clean) {
        view.fill(base ? base.record : null);
        lastSig = editSig(); // not an edit
        rev = base ? { [base.sop]: 1 } : {};
      }
      priorBase = base;
    }

    return {
      name: "report",
      dirty() {
        const metadata = currentMetadata();
        const base = baseline(metadata, ctx.me);
        return { savable: differs(fields(), base) || (base && mustBuildAgain(base.sop)) || pdfStale(metadata, ctx.me, base) ? 1 : 0 };
      },
      // The saved state the tab shows: {savedAt, by} of the user's newest report, or null.
      stored() {
        const base = baseline(currentMetadata(), ctx && ctx.me);
        return base ? { savedAt: base.record.savedAt || base.savedAt, by: base.record.by } : null;
      },
      build(c) {
        const O = objectsApi();
        const f = fields();
        const base = baseline(c.metadata, c.user);
        const SR_CLASS = "1.2.840.10008.5.1.4.1.1.88.33";
        // Only the PDF is missing: one of the stored report, nothing else.
        if (!differs(f, base) && !(base && mustBuildAgain(base.sop)) && pdfStale(c.metadata, c.user, base)) {
          const measurements = view.measurements(base.record.measurementIds, c.metadata) || [];
          let pdfOnly;
          try {
            pdfOnly = buildPdf(c, base.record, measurements, { sop: base.sop, sopClass: SR_CLASS });
          } catch (error) {
            if (root.console) root.console.warn("[save] the report PDF could not be made:", error);
            return { objects: [], skipped: [{ reason: "pdf_failed" }] };
          }
          return {
            objects: [pdfOnly],
            skipped: [],
            onStored(result) {
              if (result.stored.includes(pdfOnly.sopInstanceUid)) storedPdf = { sop: pdfOnly.sopInstanceUid, sr: base.sop, savedAt: c.now.toISOString(), supersedes: supersedesOf([pdfOnly]) };
              refresh();
            },
          };
        }
        // Unticked: the user's current PDF is of an older report, so the SR hides it.
        const onWay = (set) => sentSet(c.user, set).map((item) => item.sop);
        const stalePdfs = wantsPdf() ? [] : [...ownPdfs(c.metadata, c.user).map((o) => o.sop), ...(storedPdf ? [storedPdf.sop] : []), ...onWay("pdf")];
        const supersedes = withHidden([...ownReports(c.metadata, c.user).map((o) => o.sop).filter((sop) => known.has(sop)), ...(base ? [base.sop] : []), ...onWay("sr"), ...stalePdfs]);
        const requested = view.measurements(f.measurementIds, c.metadata) || [];
        const built = O.buildReportSr({
          facts: c.facts, metadata: c.metadata, report: { findings: f.findings, impression: f.impression },
          measurements: requested, by: c.by, user: c.user, supersedes,
          predecessor: base ? { series: base.series, sop: base.sop } : undefined, now: c.now,
        });
        let record = null;
        try {
          record = recordOf(JSON.parse(built.dataset[RECORDS_TAG].Value[0]));
        } catch (error) {
          record = null;
        }
        // The PDF of this report (the measurements the SR holds), in the same store.
        const skipped = [];
        let pdf = null;
        if (wantsPdf()) {
          const inSr = new Set(record ? record.measurementIds : []);
          try {
            pdf = buildPdf(c, f, requested.filter((m) => m && inSr.has(String(m.id))), { sop: built.sopInstanceUid, sopClass: SR_CLASS });
          } catch (error) {
            if (root.console) root.console.warn("[save] the report PDF could not be made:", error);
            skipped.push({ reason: "pdf_failed" });
          }
        }
        return {
          objects: pdf ? [built, pdf] : [built],
          skipped,
          onStored(result) {
            if (pdf && result.stored.includes(pdf.sopInstanceUid)) storedPdf = { sop: pdf.sopInstanceUid, sr: built.sopInstanceUid, savedAt: c.now.toISOString(), supersedes: supersedesOf([pdf]) };
            else if (!pdf && stalePdfs.length && result.stored.includes(built.sopInstanceUid)) storedPdf = null; // superseded by the SR
            if (!result.stored.includes(built.sopInstanceUid) || !record) {
              refresh();
              return;
            }
            noteEdit();
            stored = { sop: built.sopInstanceUid, series: built.seriesInstanceUid, savedAt: c.now.toISOString(), record, supersedes };
            knownSop = stored.sop;
            rev = { ...rev, [stored.sop]: 1 };
            priorBase = stored;
            // Unchanged since it was built: the ticks become what the report holds (a measurement it could not take is
            // no longer ticked, so the report is not dirty for it).
            const now = fields();
            if (now.findings === f.findings && now.impression === f.impression && sameIds(now.measurementIds, f.measurementIds)) {
              view.fill(record);
              lastSig = editSig();
            }
            refresh();
          },
        };
      },
      // As measurements: the report, or its PDF, of an earlier session that is on its way.
      sent(item) {
        const savedAt = savedAtOf(item);
        const supersedes = (last) => [...new Set([...item.supersedes, ...((last && last.supersedes) || [])])];
        if (item.marker.set === "pdf") {
          if (laterSent(storedPdf, item)) storedPdf = { sop: item.sop, sr: item.records && typeof item.records.sr === "string" ? item.records.sr : null, savedAt, supersedes: supersedes(storedPdf) };
          return;
        }
        const record = recordOf(item.records);
        if (!record || !laterSent(stored, item)) return;
        stored = { sop: item.sop, series: item.series, savedAt, record, supersedes: supersedes(stored) };
        if (knownSop === null || item.supersedes.includes(knownSop)) knownSop = item.sop;
      },
      several() {
        const here = live(currentMetadata(), ctx.me);
        const sops = ownReports(currentMetadata(), ctx.me).filter((o) => recordOf(o.records)).map((o) => o.sop);
        if (here && !sops.includes(here.sop)) sops.push(here.sop);
        return { n: sops.length, sops };
      },
      onSent: refresh,
      draft() {
        const f = fields();
        noteEdit(); // a change the tab did not report through changed()
        return { ...f, base: knownSop, pdf: pdfOf(), changedAt: editedAt, ...(nonEmpty(rev) ? { rev } : {}) };
      },
      restore(d, { clean = false } = {}) {
        if (!isObj(d)) return;
        knownSop = typeof d.base === "string" ? d.base : null;
        draftPending = true;
        if (typeof d.pdf === "boolean" && typeof view.setPdf === "function") view.setPdf(d.pdf);
        view.fill({ findings: str(d.findings), impression: str(d.impression), measurementIds: d.chosen && Array.isArray(d.measurementIds) ? d.measurementIds.map(String) : null });
        editedAt = Number.isFinite(d.changedAt) ? d.changedAt : 0;
        if (knownSop) known.add(knownSop);
        rev = isObj(d.rev) ? d.rev : editedAt ? { time: editedAt } : {};
        lastSig = editSig();
        asSent = clean ? lastSig : null;
        refresh();
      },
      hydrate(metadata) {
        sync(metadata, ctx.me);
        refresh();
      },
      // Held for another user: the tab's state line says so (state().held) instead of this user's saved line.
      // Held: the fields show the owner's frozen report, with the measurements she ticked (her default selection
      // resolved when the hold began: her records are read-only now, so the default would be the next user's).
      onHeld(hold) {
        if (hold && hold.draft) {
          const d = hold.draft;
          view.fill({ findings: str(d.findings), impression: str(d.impression), measurementIds: Array.isArray(d.measurementIds) ? d.measurementIds.map(String) : [] });
          lastSig = editSig(); // not an edit
        } else if (hold && hold.ticks && Array.isArray(hold.ticks.ids)) {
          // No copy: the text stays as it is; the ticks are the ones frozen when the hold began.
          try {
            const f = fields();
            view.fill({ findings: str(f.findings), impression: str(f.impression), measurementIds: hold.ticks.ids.map(String) });
            lastSig = editSig();
          } catch (error) {
            if (root.console) root.console.warn("[save] the held report's ticks could not be shown:", error);
          }
        }
        refresh();
      },
      onChanged() {
        noteEdit();
      },
      // The ticks as resolved now (the default selection included): frozen by a hold that has no copy of the report.
      heldTicks() {
        const f = fields();
        return { ids: (f.measurementIds || []).map(String), chosen: !!f.chosen };
      },
      // Its owner is back after a hold with no copy: ticks that were her default selection are the default again.
      heldTicksBack(ticks) {
        if (!ticks || ticks.chosen) return;
        try {
          const f = fields();
          view.fill({ findings: str(f.findings), impression: str(f.impression), measurementIds: null });
          lastSig = editSig();
        } catch (error) {
          if (root.console) root.console.warn("[save] the report's default ticks could not be restored:", error);
        }
      },
      // The user became known (or changed): their own stored report. Another user's report never fills the fields; the
      // previous user's (kept in their own draft entry) leaves.
      onUser(key, previous) {
        const metadata = currentMetadata();
        if (previous) {
          stored = null;
          knownSop = null;
          priorBase = null;
          draftPending = false;
          asSent = null;
          known.clear();
          rev = {};
          view.fill(null);
          lastSig = editSig();
        }
        if (!metadata) return; // hydrate() reads it once the study is loaded
        sync(metadata, key);
        refresh();
      },
    };
  }

  function register(part) {
    if (!part || typeof part.name !== "string" || !part.name) throw new TypeError("a save part needs a name");
    for (const fn of ["dirty", "build", "draft", "restore"]) {
      if (typeof part[fn] !== "function") throw new TypeError(`save part ${part.name} needs ${fn}()`);
    }
    parts.set(part.name, part);
    // The restored draft (the current user's own) reaches a part registered later too.
    if (ctx && ctx.draft && !ctx.restored.has(part.name) && ctx.draft.parts[part.name] !== undefined) restorePart(part);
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
      p.restore(ctx.draft.parts[p.name], { clean: Array.isArray(ctx.draft.clean) && ctx.draft.clean.includes(p.name) });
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
  const allowed = (what) => !DV.viewerConfig || DV.viewerConfig.allowed(what.key);
  function stopped(c, what) {
    if (offered() && (!what || allowed(what))) return false;
    setStatus(c, `Not saved: ${offered() ? what.off : SWITCHED_OFF}`);
    return true;
  }
  const REGISTRATIONS = { key: "registrationStore", off: "storing registrations was switched off" };
  const switchedOff = (list) => list.map((o) => ({ sopInstanceUid: o && o.sopInstanceUid, error: SWITCHED_OFF, kind: o && o.kind }));
  const canDraft = (c) => offered() && !!(c && c.sink && typeof c.sink.saveDraft === "function" && typeof c.sink.loadDraft === "function");

  function draftProblem(c, error, clearing) {
    const code = error && error.code;
    const onWay = ctx === c ? sentOf(c, c.me).filter(Outbox.onItsWay).length : 0;
    clearing = clearing && !onWay;
    if (code === "DV_DRAFTS_UNAVAILABLE") {
      // Clearing after a save, or storage that was never there: nothing the user can act on beyond saving.
      if (!clearing && !c.unavailableShown) {
        c.unavailableShown = true;
        setStatus(c, "Drafts are unavailable in this browser; save to keep your work");
      }
      return;
    }
    if (clearing) return;
    c.lastError = { kind: "draft", error };
    if (code === "DV_DRAFT_NEWER") {
      if (!c.newerShown) setStatus(c, "A newer version of the viewer kept unsaved work of this study: it is left as it is, and unsaved work isn't kept as a draft here; save it to the study");
      c.newerShown = true;
      return;
    }
    if (onWay && !hasSavable(null)) {
      setStatus(c, `Saving ${plural(onWay, "object")}...; no draft can be kept of ${onWay === 1 ? "it" : "them"} (${draftReason(error)}), so keep the viewer open until ${onWay === 1 ? "it is" : "they are"} saved`);
      return;
    }
    if (code === "DV_DRAFT_TOO_LARGE") setStatus(c, "Unsaved work is too large to keep as a draft; save it to the study");
    else if (code === "DV_DRAFT_QUOTA") setStatus(c, "Browser storage is full; unsaved work is not kept as a draft; save it to the study");
    else setStatus(c, `Unsaved work could not be kept as a draft (${msg(error)}); save it to the study`);
  }

  // The draft is one per study with every user's work under their own key (the identity key; "" for work made before any
  // name was known): {v: 2, users: {"<key>": {parts, downloaded?}}}. A session reads and writes only its current user's
  // entry, so another user's unsaved work is never restored here, never saved under this user's name and never dropped.
  // A v1 draft ({v: 1, user?, parts, downloaded?}, one per study) reads as its user's entry ("" without a user).
  // A dictionary of user key -> entry without inherited keys: a user named "__proto__" is an entry like any other.
  const dict = () => Object.create(null);

  const DRAFT_VERSION = 2;

  function draftEntries(raw) {
    const out = dict();
    if (!isObj(raw)) return out;
    // Work that a newer version of the viewer kept, in a form of its own: left as it is (readDraftEntries).
    if (raw.v > DRAFT_VERSION) throw Object.assign(new Error("a newer version of the viewer wrote it"), { code: "DV_DRAFT_NEWER" });
    if (raw.v === 1 && isObj(raw.parts)) {
      out[typeof raw.user === "string" ? raw.user.toLowerCase() : ""] = { parts: raw.parts, ...(raw.downloaded ? { downloaded: true } : {}) };
    } else if (raw.v === 2 && isObj(raw.users)) {
      for (const [key, e] of Object.entries(raw.users)) if (isObj(e) && isObj(e.parts)) out[key] = e;
      // A v1 draft an older tab wrote for a user with an entry here (drafts.js `legacy`): merged into it, not dropped.
      const old = raw.legacy;
      if (isObj(old) && old.v === 1 && isObj(old.parts)) {
        const key = typeof old.user === "string" ? old.user.toLowerCase() : "";
        const e = { parts: old.parts, ...(old.downloaded ? { downloaded: true } : {}) };
        if (out[key]) {
          const merged = mergeEntries(out[key], e);
          delete merged._merge;
          out[key] = merged;
        } else out[key] = e;
      }
    }
    return out;
  }

  // -> the stored entries, or null when the read failed (not an empty draft: nothing may be written over it then).
  async function readDraftEntries(c) {
    if (!c.sink || typeof c.sink.loadDraft !== "function") return dict();
    try {
      const entries = draftEntries(await c.sink.loadDraft(c.studyUid));
      for (const key of Object.keys(entries)) {
        entries[key] = Outbox.unexpired(entries[key], Date.now());
        if (entries[key]) continue;
        delete entries[key];
        c.expired = true;
      }
      return entries;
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
    // What was deleted: all of it beside the part it is missing from; else what a draft had as unsaved, as another tab may have it still.
    for (const p of parts.values()) {
      if (typeof p.gone !== "function" || heldOf(p) || stale.includes(p.name)) continue;
      const list = [...p.gone()].filter(([, g]) => out[p.name] !== undefined || g.drafted).map(([id, { rev, at }]) => [id, { rev, at }]);
      const left = Versions.fresh(Object.fromEntries(list), Date.now());
      if (nonEmpty(left)) gone[p.name] = left;
    }
    const kept = Array.isArray(c.previousReport) && c.previousReport.length ? { previousReport: c.previousReport } : {};
    const entry = any || c.downloaded || kept.previousReport || nonEmpty(gone) ? { parts: out, changedAt: c.changedAt || 0, ...kept, ...(nonEmpty(gone) ? { gone } : {}), ...(clean.length ? { clean } : {}), ...(c.downloaded ? { downloaded: true } : {}) } : null;
    return { key: c.me || "", entry, stale };
  }

  // What another tab wrote into an entry since this tab last wrote or brought it in (`base`; none: all of it): the
  // records, key images, deletions and other parts that base lacks or has otherwise. -> an entry, or null when there is nothing.
  function foreignOf(stored, base, removed) {
    if (!isObj(stored) || !isObj(stored.parts)) return null;
    const gone = removed || { records: new Map(), items: new Map() };
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    const bp = isObj(base) && isObj(base.parts) ? base.parts : {};
    const out = {};
    for (const [name, part] of Object.entries(stored.parts)) {
      const b = bp[name];
      if (b !== undefined && same(part, b)) continue;
      if (name === "measurements" && isObj(part)) {
        const bm = isObj(b) ? b : {};
        const baseRecs = new Map((Array.isArray(bm.records) ? bm.records : []).filter(isObj).map((r) => [String(r.id), r]));
        const at = (m, id) => (isObj(m) ? m[id] : undefined);
        const records = (Array.isArray(part.records) ? part.records : []).filter(isObj).filter((r) => {
          const id = String(r.id);
          // An unchanged copy of a record this tab removed is stale: it stays removed.
          if (gone.records.has(id) && gone.records.get(id) === draftRecordSig(part, r)) return false;
          const o = baseRecs.get(id);
          return !o || !same(o, r) || !same(at(bm.gsps, id), at(part.gsps, id)) || !same(at(bm.changedAt, id), at(part.changedAt, id)) || !same(at(bm.rev, id), at(part.rev, id));
        });
        if (!records.length) continue;
        const ids = new Set(records.map((r) => String(r.id)));
        const pick = (m) => (isObj(m) ? Object.fromEntries(Object.entries(m).filter(([id]) => ids.has(id))) : {});
        out[name] = { ...part, records, gsps: pick(part.gsps), changedAt: pick(part.changedAt), rev: pick(part.rev) };
      } else if (name === "keyImages" && isObj(part)) {
        const have = new Set((isObj(b) && Array.isArray(b.items) ? b.items : []).map(kiKey));
        const items = (Array.isArray(part.items) ? part.items : []).filter((r) => !have.has(kiKey(r)) && gone.items.get(kiKey(r)) !== itemRevSig(part, kiKey(r)));
        if (!items.length) continue;
        out[name] = { ...part, items };
      } else out[name] = part;
    }
    const basePrev = isObj(base) && Array.isArray(base.previousReport) ? base.previousReport : [];
    const prev = (Array.isArray(stored.previousReport) ? stored.previousReport : []).filter((x) => !basePrev.some((y) => same(x, y)));
    const forgotten = {};
    for (const [name, list] of Object.entries(isObj(stored.gone) ? stored.gone : {})) {
      const mine = (isObj(base) && isObj(base.gone) && base.gone[name]) || {};
      const left = Object.entries(isObj(list) ? list : {}).filter(([id, g]) => !same(mine[id], g));
      if (left.length) forgotten[name] = Object.fromEntries(left);
    }
    if (!Object.keys(out).length && !prev.length && !nonEmpty(forgotten)) return null;
    const clean = (Array.isArray(stored.clean) ? stored.clean : []).filter((name) => out[name] !== undefined);
    return {
      parts: out,
      changedAt: entryTime(stored),
      ...(clean.length ? { clean } : {}),
      ...(prev.length ? { previousReport: prev } : {}),
      ...(nonEmpty(forgotten) ? { gone: forgotten } : {}),
      ...(stored.downloaded && !(isObj(base) && base.downloaded) ? { downloaded: true } : {}),
    };
  }

  // A measurement record with what decides its merge (its GSPS and change time), as one comparable string.
  function draftRecordSig(part, r) {
    const id = String(r.id);
    const at = (m) => (isObj(m) ? m[id] : undefined);
    return JSON.stringify([r, at(part.gsps), at(part.changedAt), at(part.rev)]);
  }

  const itemRevSig = (part, k) => JSON.stringify((isObj(part.rev) && part.rev[k]) || {});

  // What this tab removed from an entry between two of its writes (`prior` -> `next`, its own content), remembered for
  // foreignOf; what it has again is forgotten.
  function noteRemoved(c, key, prior, next) {
    const r = c.ownRemoved.get(key) || { records: new Map(), items: new Map() };
    const pm = prior && isObj(prior.parts) && isObj(prior.parts.measurements) ? prior.parts.measurements : null;
    const nm = next && isObj(next.parts) && isObj(next.parts.measurements) ? next.parts.measurements : null;
    const nextIds = new Set((nm && Array.isArray(nm.records) ? nm.records : []).filter(isObj).map((x) => String(x.id)));
    for (const id of nextIds) r.records.delete(id);
    for (const x of (pm && Array.isArray(pm.records) ? pm.records : []).filter(isObj)) {
      if (!nextIds.has(String(x.id))) r.records.set(String(x.id), draftRecordSig(pm, x));
    }
    const pk = prior && isObj(prior.parts) && isObj(prior.parts.keyImages) ? prior.parts.keyImages : null;
    const nk = next && isObj(next.parts) && isObj(next.parts.keyImages) ? next.parts.keyImages : null;
    const nextKeys = new Set((nk && Array.isArray(nk.items) ? nk.items : []).map(kiKey));
    for (const k of nextKeys) r.items.delete(k);
    for (const x of pk && Array.isArray(pk.items) ? pk.items : []) if (!nextKeys.has(kiKey(x))) r.items.set(kiKey(x), itemRevSig(pk, kiKey(x)));
    c.ownRemoved.set(key, r);
  }

  // `own` without what another tab removed from the stored entry since this tab's base, when this tab's copy is
  // unchanged from that base (then it is not this tab's work, only its copy of what is gone).
  function withoutRemovedElsewhere(own, base, stored) {
    const op = isObj(own.parts) ? own.parts : {};
    const bp = isObj(base.parts) ? base.parts : {};
    const sp = isObj(stored.parts) ? stored.parts : {};
    let parts = op;
    const om = op.measurements;
    const bm = bp.measurements;
    if (isObj(om) && isObj(bm) && Array.isArray(om.records)) {
      const storedIds = new Set((isObj(sp.measurements) && Array.isArray(sp.measurements.records) ? sp.measurements.records : []).filter(isObj).map((x) => String(x.id)));
      const baseRecs = new Map((Array.isArray(bm.records) ? bm.records : []).filter(isObj).map((x) => [String(x.id), x]));
      const gone = new Set(om.records.filter(isObj).filter((x) => {
        const id = String(x.id);
        const b = baseRecs.get(id);
        // A part that is gone as a whole was saved: that is no removal of what it had saved.
        if (!isObj(sp.measurements) && isObj(bm.gsps) && bm.gsps[id]) return false;
        return b && !storedIds.has(id) && draftRecordSig(om, x) === draftRecordSig(bm, b);
      }).map((x) => String(x.id)));
      if (gone.size) {
        const omit = (m) => (isObj(m) ? Object.fromEntries(Object.entries(m).filter(([id]) => !gone.has(id))) : m);
        parts = { ...parts, measurements: { ...om, records: om.records.filter((x) => !(isObj(x) && gone.has(String(x.id)))), gsps: omit(om.gsps), changedAt: omit(om.changedAt), ...(om.rev ? { rev: omit(om.rev) } : {}) } };
      }
    }
    const ok = op.keyImages;
    const bk = bp.keyImages;
    if (isObj(ok) && isObj(bk) && Array.isArray(ok.items)) {
      const storedKeys = new Set((isObj(sp.keyImages) && Array.isArray(sp.keyImages.items) ? sp.keyImages.items : []).map(kiKey));
      const baseItems = new Map((Array.isArray(bk.items) ? bk.items : []).map((x) => [kiKey(x), x]));
      const items = ok.items.filter((x) => {
        const b = baseItems.get(kiKey(x));
        return !(b && !storedKeys.has(kiKey(x)) && JSON.stringify(b) === JSON.stringify(x));
      });
      if (items.length !== ok.items.length) parts = { ...parts, keyImages: { ...ok, items } };
    }
    return parts === op ? own : { ...own, parts };
  }

  // The held parts' work as their owners' entries: owner key -> {name, entry, parts: [part]}.
  function heldEntries(c) {
    const out = new Map();
    for (const p of parts.values()) {
      const hold = heldOf(p);
      // No frozen copy (it could not be made): nothing to write, and the hold stays until its owner is back or Discard.
      if (!hold || !hold.draft) continue;
      const part = JSON.parse(JSON.stringify(hold.draft)); // as it was when the hold began
      const h = out.get(hold.key) || { name: hold.name, hold, entry: { parts: {}, changedAt: Date.now() }, parts: [] };
      h.entry.parts[p.name] = part;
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
      if (names.length) said.push(`${heldSaid(h.name, names.sort())} kept in ${h.name}'s draft; the page shows your own work again`);
    }
    if (said.length) setStatus(c, said.join("; "));
    heldChanged(c);
  }

  // Writes one snapshot into the study's draft: the entry of its user only (read again first, so what another tab or user
  // wrote is kept). Work made before the name was known ("") is the user's once they are known: that entry goes, whatever
  // else is written. An entry of this user that this session has not read yet is never cleared or replaced: merged.
  // -> true once written; false when the write failed (c.lastDraftError; `quiet`: no status line, the caller says it).
  function persistDraft(c, snap, opts) {
    return underLock(c, () => persistDraftNow(c, snap, opts));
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

  async function persistDraftNow(c, snap, { quiet = false } = {}) {
    const entries = await readDraftEntries(c);
    if (!entries) {
      // The stored draft could not be read: writing would replace every other user's entry. The work stays in memory.
      const error = c.newerDraft ? c.lastDraftReadError : Object.assign(new Error(`the stored draft could not be read (${msg(c.lastDraftReadError)})`), { code: "DV_DRAFT_READ" });
      c.lastDraftError = error;
      if (!quiet) draftProblem(c, error, !hasWork(snap.entry));
      return false;
    }
    const outboxes = new Map(Object.entries(entries).map(([user, e]) => [user, Array.isArray(e.outbox) ? e.outbox.filter(isObj) : []]));
    if (c.entriesUnread && ctx !== c) {
      // Closed before the stored draft could be read: merged into, never replaced.
      c.entriesUnread = false;
      for (const k of Object.keys(entries)) c.untouched.add(k);
    }
    if (c.entriesUnread) {
      // The first read that works since the one at open failed. The current user's own entry is brought into the
      // session once, as the open would have done, and replaced from then on (merging it into every write would bring
      // back what they removed or saved since). The other entries were never read here: merged into, never replaced.
      c.entriesUnread = false;
      for (const k of Object.keys(entries)) if (k !== "" && k !== c.me) c.untouched.add(k);
      if (c.me && entries[c.me] && !c.restoring) {
        takeOutbox(c, entries[c.me], c.me);
        const brought = adoptEntry(c, entries[c.me], c.me);
        adoptSent(c);
        reviewSent(c);
        const said = broughtText(brought);
        const over = kiOverNow();
        if (said || over) setStatus(c, [said && `Your earlier unsaved work was brought in: ${said}`, over].filter(Boolean).join("; "));
        if (snap.key === c.me) snap = draftSnapshot(c);
      }
    }
    const before = entries[snap.key];
    // This tab's own content of the entry: the snapshot, plus the last stored copy of a part whose draft could not be
    // made (older, but theirs) instead of that part leaving the entry.
    let own = snap.entry;
    for (const n of snap.stale || []) {
      if (!before || !isObj(before.parts) || before.parts[n] === undefined) continue;
      own = own ? { ...own, parts: { ...own.parts } } : { parts: {}, changedAt: entryTime(before) };
      if (own.parts[n] === undefined) own.parts[n] = before.parts[n];
    }
    if (c.untouched.has(snap.key) && entries[snap.key]) {
      if (own) entries[snap.key] = mergeEntries(own, entries[snap.key]);
    } else {
      // What another tab wrote into the entry since this one last wrote it is kept, merged record by record (an unsaved
      // edit beats a clean copy, the newer edit wins); what this tab removed since stays removed.
      const base0 = c.ownBase.get(snap.key);
      const foreign = before ? foreignOf(before, base0, c.ownRemoved.get(snap.key)) : null;
      // What another tab removed since this one last wrote, and this one still has unchanged, is not written back.
      const mine = own && before && base0 ? withoutRemovedElsewhere(own, base0, before) : own;
      if (mine && foreign) entries[snap.key] = mergeEntries(mine, foreign);
      else if (mine || foreign) entries[snap.key] = mine || foreign;
      else delete entries[snap.key];
    }
    if (entries[snap.key]) delete entries[snap.key]._merge;
    if (c.draftKey === "" && snap.key !== "") delete entries[""];
    // Work held for another user (their draft could not be written when the user changed) goes into their own entry now.
    const held = heldEntries(c);
    for (const [owner, h] of held) {
      const merged = entries[owner] ? mergeEntries(h.entry, entries[owner]) : h.entry;
      delete merged._merge;
      entries[owner] = merged;
    }
    const elsewhere = putOutboxes(c, entries, outboxes);
    if (ctx === c && !offered()) {
      // Switched off while the stored draft was read: the work stays in memory, and is written when it is on again.
      c.lastDraftError = new Error(SWITCHED_OFF);
      return false;
    }
    const news = [...c.out.values()].map((item) => [item, item.news]);
    try {
      await saveEntries(c, entries);
      for (const [item, said] of news) if (item.news === said && c.inDraft.has(item.sop)) item.news = null;
      if (elsewhere.length && ctx === c) heardElsewhere(c, elsewhere);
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
      noteRemoved(c, snap.key, prior, base);
      if (base) c.ownBase.set(snap.key, base);
      else c.ownBase.delete(snap.key);
      if (c.lastError && c.lastError.kind === "draft") c.lastError = null;
      if (held.size && ctx === c) heldWritten(c, held);
      if (ctx === c && snap.key === c.me && !c.saving && !c.restoring) takeNewer(c, own, entries[snap.key]);
      return true;
    } catch (error) {
      c.lastDraftError = error;
      if (!quiet) draftProblem(c, error, !hasWork(snap.entry));
      return false;
    }
  }

  // Another tab's later work in the entry just written (`now`), where this tab's (`own`, as written) is as it was: taken over, so that
  // no save of this tab's brings back what was changed or deleted there.
  function takeNewer(c, own, now) {
    const said = { changed: 0, deleted: 0 };
    for (const p of parts.values()) {
      const written = own && own.parts ? own.parts[p.name] : undefined;
      if (typeof p.takeNewer !== "function" || !isObj(written) || heldOf(p)) continue;
      c.restoring = true;
      try {
        const took = p.takeNewer(written, now && now.parts ? now.parts[p.name] : null, (now && now.gone && now.gone[p.name]) || {});
        for (const name of Object.keys(said)) said[name] += took[name];
      } catch (error) {
        if (root.console) root.console.warn(`[save] the ${p.name} part could not take another tab's changes:`, error);
      } finally {
        c.restoring = false;
      }
    }
    if (!said.changed && !said.deleted) return;
    const what = [said.changed && `${said.changed} changed`, said.deleted && `${said.deleted} deleted`].filter(Boolean).join(" and ");
    setStatus(c, `Unsaved work as another window of yours left it: ${what} there`);
    scheduleDraft();
  }

  // Why a draft write failed, for a status line.
  function draftReason(error) {
    const code = error && error.code;
    if (code === "DV_DRAFT_QUOTA") return "browser storage is full";
    if (code === "DV_DRAFT_TOO_LARGE") return "it is too large";
    if (code === "DV_DRAFTS_UNAVAILABLE") return /UID/.test(msg(error)) ? "this study's UID makes no draft key" : "browser storage is blocked";
    if (code === "DV_DRAFT_READ") return "the stored draft could not be read";
    if (code === "DV_DRAFT_NEWER") return "a newer version of the viewer keeps this study's draft";
    return msg(error);
  }

  // Draft writes run one after another (each reads the stored draft before writing it).
  // -> Promise<boolean>: whether this snapshot was written.
  function queueDraft(c, snap, opts) {
    c.draftChain = c.draftChain.then(() => persistDraft(c, snap, opts)).catch((error) => {
      if (root.console) root.console.warn("[save] the draft could not be written:", error);
      c.lastDraftError = error;
      return false;
    });
    return c.draftChain;
  }

  const DRAFT_WAIT_MS = 5000;
  const LATE = Symbol("late");
  const UNREAD = "The study's draft can't be read yet, as the draft store doesn't answer: unsaved work of an earlier session is shown once it does";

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
      if (c.status === UNREAD) setStatus(c, "");
      if (read && ctx === c && canDraft(c)) writeDraft(c);
    });
    return null;
  }

  // That no copy is kept on this computer, while the draft store doesn't answer, for the end of a status line; or "".
  function noCopyNote(c) {
    if (!canDraft(c) || !c.unanswered.size) return "";
    return `; no copy is kept on this computer, as the draft store doesn't answer${unsettled(c).length || hasSavable(null) ? ": keep the viewer open until it is saved" : ""}`;
  }

  // The store has answered after all: the line doesn't say so any longer.
  function dropCopyNote(c) {
    if (ctx !== c || c.unanswered.size || !NO_COPY.test(c.status)) return;
    const failed = c.status === c.failedLine;
    setStatus(c, c.status.replace(NO_COPY, ""));
    if (failed) c.failedLine = c.status;
  }
  const NO_COPY = /; no copy is kept on this computer, as the draft store doesn't answer(: keep the viewer open until it is saved)?/;

  // Writes the current user's draft now: every part with dirt, or none (their entry removed) when no part has any.
  function writeDraft(c = ctx, opts) {
    if (!canDraft(c)) return Promise.resolve();
    if (c.draftTimer) {
      cancel(c.draftTimer);
      c.draftTimer = null;
    }
    return queueDraft(c, draftSnapshot(c), opts);
  }

  // `touched`: the user changed their work (not a sync with what is stored): the session's work is the newer from now.
  function scheduleDraft(touched) {
    const c = ctx;
    if (c && touched && !c.restoring) c.changedAt = Date.now();
    if (!canDraft(c) || c.restoring) return;
    if (c.draftTimer) cancel(c.draftTimer);
    c.draftTimer = later(() => {
      if (ctx !== c) return;
      c.draftTimer = null;
      writeDraft();
    }, c.debounceMs);
  }

  // ---- hydration ----

  function ownStoredSops(metadata, user) {
    if (!metadata || !user) return [];
    try {
      return objectsApi().ownInForce(metadata, user, "gsps:").map((o) => o.sop);
    } catch (error) {
      return [];
    }
  }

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
  const bringNewer = (clean) => hydrateParts([...parts.values()].filter((p) => clean.includes(p.name) || p.name === "measurements"), false);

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
    const keepOwn = first ? !!c.draft : true;
    MS.hydrate({
      me: c.me,
      knownSops: first && !c.draft ? [] : [...c.knownSops],
      keepOwn,
      // The records this hydrate added are in: the user may have become known meanwhile, so theirs are claimed now.
      onDone() {
        if (ctx !== c) return;
        if (c.me && typeof MS.claimOwn === "function") for (const sop of MS.claimOwn(c.me)) c.knownSops.add(sop);
        for (const sop of ownStoredSops(currentMetadata(), c.me)) c.knownSops.add(sop);
        reviewSent(c);
        tellSeveral(c);
        notify();
      },
    });
    // What is stored now is known from here on (hydrate took its copy of the list above).
    const e = entry();
    Promise.resolve(e && e.loadPromise)
      .then((loaded) => {
        if (ctx !== c) return;
        const metadata = (loaded && loaded.metadata) || currentMetadata();
        for (const sop of ownStoredSops(metadata, c.me)) c.knownSops.add(sop);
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
    else if (c.unanswered.size) setStatus(c, UNREAD);
    const me = await currentUserKey(c);
    if (ctx !== c) return;
    // The work made before any name was known ("", and a v1 draft without a user) is restored; then the current user's
    // own entry is merged into it (becomeUser). Every other user's entry stays as it is, unread.
    c.untouched = new Set(Object.keys(entries).filter((k) => k !== ""));
    c.draftKey = entries[""] ? "" : null;
    if (entries[""]) {
      c.ownBase.set("", ownCopy(entries[""]));
      takeOutbox(c, entries[""], me);
      c.draft = { ...entries[""], user: me };
      c.changedAt = entryTime(entries[""]);
      c.previousReport = Array.isArray(entries[""].previousReport) ? entries[""].previousReport : [];
      c.downloaded = !!entries[""].downloaded;
      c.restoring = true;
      try {
        for (const p of parts.values()) if (c.draft.parts[p.name] !== undefined) restorePart(p);
      } finally {
        c.restoring = false;
      }
    }
    await becomeUser(c, me);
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
    c.sayOnceLoaded = "";
    reviewSent(c);
    c.openLine = c.status;
    tellSeveral(c);
    if (c.expired && canDraft(c)) writeDraft(c, { quiet: true });
    if (!c.watching && sentOf(c, c.me).some((item) => item.unseen && Outbox.onItsWay(item))) watchDraft(c);
  }

  const COUNTS = ["", "", "two", "three", "four", "five", "six"];
  const countText = (n) => COUNTS[n] || String(n);

  // Several saves of one kind are in force, as none of them knew of the other: said once. `after`: what the line says already stays.
  function tellSeveral(c, after = false) {
    if (ctx !== c || c.saving || c.openLine === null || !c.me || !currentMetadata()) return;
    const said = [];
    const tell = (several, text) => {
      if (several.n < 2 || several.sops.every((sop) => c.toldSeveral.has(sop))) return;
      for (const sop of several.sops) c.toldSeveral.add(sop);
      said.push(text(countText(several.n)));
    };
    const all = (n) => (n === "two" ? "both" : "them all");
    const newest = (what) => (n) => `${n[0].toUpperCase()}${n.slice(1)} saves of ${what} are in the study: the newest is shown, and the next save replaces ${all(n)}`;
    for (const [name, what] of [["keyImages", "your key images"], ["report", "your report"]]) {
      const p = parts.get(name);
      if (p && typeof p.several === "function" && !heldOf(p)) tell(p.several(), newest(what));
    }
    const regs = new Map();
    for (const o of objectsApi().ownInForce(currentMetadata(), c.me, "reg:")) regs.set(o.set, [...(regs.get(o.set) || []), o.sop]);
    for (const sops of regs.values()) tell({ n: sops.length, sops }, newest("a registration"));
    const mp = parts.get("measurements");
    if (mp && typeof mp.several === "function") tell(mp.several(), (n) => `Measurements of ${n} saves are shown together`);
    if (!said.length) return;
    const keep = !!c.status && (after || c.status === c.failedLine || c.status === c.openLine);
    const failed = !!c.status && c.status === c.failedLine;
    setStatus(c, [...(keep ? [c.status] : []), ...said].join("; "));
    if (failed) c.failedLine = c.status;
  }

  // ---- storing ----

  // Adds what was stored to the open study and re-reads its metadata. -> a note for the status line, or "". Once the
  // study is closed its source answers no more (session-source.js): the save ends then, not waiting for it.
  async function joinStudy(c, stored) {
    let note = "";
    const src = c.source;
    if (src && typeof src.can === "function" && src.can("addObjects") && typeof src.addObjects === "function") {
      try {
        const r = await unlessClosed(c, src.addObjects(stored));
        // A stored object the source files under another study or patient is never shown with this one: say so.
        const elsewhere = r && Array.isArray(r.skipped) ? r.skipped.filter((s) => s && s.reason === "other_study").length : 0;
        if (elsewhere) note = `; ${plural(elsewhere, "object")} not shown in this study (the source files it under another study or patient)`;
        else if (r && Array.isArray(r.failed) && r.failed.length) note = "; not all are shown in the study yet";
      } catch (error) {
        note = "; not shown in the study yet";
      }
    }
    try {
      if (c.studyStore && typeof c.studyStore.reloadStudyMetadata === "function") {
        await unlessClosed(c, c.studyStore.reloadStudyMetadata(c.studyUid));
      }
    } catch (error) {
      note = "; not shown in the study yet";
    }
    return note;
  }

  function describe(c, { stored, queued = [], failed, skipped }, verb) {
    const out = [];
    if (stored.length) out.push(`${verb} ${plural(stored.length, "object")}`);
    if (queued.length) out.push(`Saving ${plural(queued.length, "object")}...`);
    const byPart = new Map();
    for (const s of skipped) {
      const name = s.part || "measurements";
      if (!byPart.has(name)) byPart.set(name, []);
      byPart.get(name).push(s);
    }
    for (const [name, list] of byPart) {
      const [one, many] = PART_NOUN[name] || ["item", "items"];
      const reasons = [...new Set(list.map((s) => SKIP_TEXT[s.reason] || String(s.reason || "unknown")))];
      out.push(`${plural(list.length, one, many)} not saved (${reasons.join(" or ")})`);
    }
    if (failed.length) out.push(`${failed.length} failed (${[...new Set(failed.map((f) => String(f.error || "error")))].join(", ")})`);
    return out.length ? out.join("; ") : "Nothing to save";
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

  // After a store: the error, the download fallback and what "Download instead" re-runs.
  function noteFailures(c, encoded, failed, supersedes, handlers) {
    const failedSops = new Set(failed.map((f) => f.sopInstanceUid));
    const again = encoded.filter((o) => failedSops.has(o.sopInstanceUid));
    c.lastFailed = again.length ? { objects: again, supersedes, handlers } : null;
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
    const of = (count, one, many) => (count === n ? (n === 1 ? `It ${one}` : `They ${many}`) : `${count} of them ${count === 1 ? one : many}`);
    const said = [];
    if (rest) said.push(`${of(rest, "is", "are")} not kept anywhere else and can't be brought back.`);
    if (maybe) said.push(`${of(maybe, "may have arrived", "may have arrived")} at the server: the viewer was closed before that was known. If not, ${maybe === 1 ? "it" : "they"} can't be brought back.`);
    if (listed) said.push(listed === n ? `The study's storage lists ${n === 1 ? "it" : "them"}; nothing is sent again.` : `The study's storage lists ${listed} of them.`);
    return `Discard the viewer's copy of ${plural(n, "object")} that could not be stored? ${said.join(" ")}`;
  }

  // Gives up the current user's failed objects that can be (the UI asks first). -> how many
  function discardFailed() {
    const c = ctx;
    if (!c || c.saving || c.sending.size) return 0;
    const items = discardable(c);
    if (!items.length) return 0;
    const shown = items.filter((item) => !listedThere(c, item)).map((item) => item.sop);
    for (const item of items) {
      for (const [set, sop] of [...c.regStored]) if (sop === item.sop) c.regStored.delete(set);
      doneWith(c, item.sop);
    }
    if (shown.length && c.source && typeof c.source.dropObjects === "function") {
      c.source.dropObjects(c.studyUid, shown);
      // A source that says what changes in its studies says this too.
      if (typeof c.source.studyState !== "function" && c.studyStore && typeof c.studyStore.reloadStudyMetadata === "function") {
        Promise.resolve(c.studyStore.reloadStudyMetadata(c.studyUid)).catch(() => {});
      }
    }
    setStatus(c, `Discarded ${plural(items.length, "object")} that could not be stored`);
    sentChanged(c);
    writeDraft(c);
    return items.length;
  }

  // "the study of 2024-03-05" while no pane shows this study, else "".
  function elsewhere(c) {
    const shown = ((c.grid && c.grid.controllers) || []).map((p) => p && p.studyEntry && p.studyEntry.studyInstanceUID).filter(Boolean);
    if (!shown.length || shown.includes(c.studyUid)) return "";
    const date = String((currentMetadata() || {}).StudyDate || "");
    if (!date) return "the study opened first";
    return `the study of ${root.DVDateFormat ? root.DVDateFormat.format(date) : date}`;
  }

  const reasonsOf = (items) => [...new Set(items.map((item) => item.error || "error"))].join(", ");

  // What failed after it was sent, for the bar: the current user's.
  function failedText(c) {
    const failed = failedSent(c);
    return failed.length ? `Not saved: ${reasonsOf(failed)}` : "";
  }

  function sayFailed(c) {
    const where = elsewhere(c);
    const said = [];
    const mine = failedSent(c);
    if (mine.length) {
      const there = mine.filter((item) => contradicted(c, item)).length;
      const unkept = `${there ? `; the study's storage has ${there === mine.length ? (there === 1 ? "it" : "them") : `${there} of them`} all the same: what needn't be saved again can be discarded in the Save menu` : ""}${looseNote(c, mine) || noCopyNote(c)}`;
      said.push(`Not saved${where ? ` (${where})` : ""}: ${plural(mine.length, "object")} could not be stored (${reasonsOf(mine)}); use Save to send ${mine.length === 1 ? "it" : "them"} again${unkept}`);
    }
    const others = new Map();
    for (const item of c.out.values()) if (item.state === "failed" && item.user !== c.me) others.set(item.user, [...(others.get(item.user) || []), item]);
    for (const [user, items] of others) {
      said.push(`Not saved${where ? ` (${where})` : ""}: ${plural(items.length, "object")} of ${nameOf(c, user) || "another user"} could not be stored (${reasonsOf(items)}): kept for ${nameOf(c, user) || "them"}`);
    }
    if (!said.length) return;
    setStatus(c, said.join("; "));
    c.failedLine = c.status;
  }

  // The status line still says what failed: as it is now.
  function renewLine(c) {
    if (ctx !== c || !c.failedLine || c.status !== c.failedLine) return;
    const open = unsettled(c);
    const waiting = open.filter(Outbox.onItsWay).length;
    if (open.length > waiting) sayFailed(c);
    else setStatus(c, waiting ? `Saving ${plural(waiting, "object")}...` : "Your earlier work is saved");
  }

  // What has no part and the draft has no room for: with the page it is gone.
  function loose(c, items = sentOf(c, c.me)) {
    if (!canDraft(c) || !c.inDraft) return [];
    return items.filter((item) => !item.part && item.object && !c.inDraft.has(item.sop));
  }
  const looseNote = (c, items) => (loose(c, items).length ? "; too large for the draft, so keep the viewer open until it is saved" : "");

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
      setStatus(c, `Saved ${plural(c.told, "object")}`);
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
    return inStudy(item.sop);
  }

  const inStudy = (sop) => instanceOf(sop) !== null;

  function instanceOf(sop) {
    for (const series of (currentMetadata() || {}).series || []) for (const inst of series.instances || []) if (inst && inst.SOPInstanceUID === sop) return inst;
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
    const unseen = [...c.out.values()].filter((item) => item.unseen && item.user === c.me && !c.sending.has(item.sop));
    if (!unseen.length || !currentMetadata()) return;
    const replaced = replacedIn(currentMetadata(), c.me);
    const studyState = c.source && typeof c.source.studyState === "function" ? c.source.studyState(c.studyUid) : null;
    const complete = !studyState || studyState.listing === "complete";
    const now = Date.now();
    let changed = false;
    let lost = false;
    for (const item of unseen) {
      const known = item.state === "failed" && !item.unsure;
      const listed = listedThere(c, item);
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
      else if (c.started && !unsettled(c).length) setStatus(c, "Your earlier work is saved");
      else renewLine(c);
      if (canDraft(c)) writeDraft(c);
    }
    if (!complete) return;
    const missing = unseen.filter((item) => c.out.has(item.sop) && !item.shown && !item.listedAt && item.state !== "stored" && !atStorage(c, item));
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
        setStatus(c, `Not saved: an object saved earlier could not be stored (${said.error})`);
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
  function putOutboxes(c, entries, stored) {
    if (c.draftKey === "" && c.me && stored.has("")) {
      stored.set(c.me, [...stored.get(""), ...(stored.get(c.me) || [])]);
      stored.delete("");
    }
    return Outbox.mergeOutboxes(entries, stored, c.out, (sop) => c.settled.has(sop) || c.dropped.has(sop));
  }

  // The entries written. Without room for everything on its way, this session's images, registrations and host's objects are left out,
  // then all of this session's: the work itself is in the parts, so only what has no part is lost with the page (see loose).
  async function saveEntries(c, entries) {
    const put = (list) => c.sink.saveDraft(c.studyUid, Object.keys(list).length ? { v: DRAFT_VERSION, users: list } : null);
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
        const raw = said.size ? await c.sink.loadDraft(c.studyUid) : null;
        if (!isObj(raw) || raw.v !== DRAFT_VERSION || !isObj(raw.users)) return;
        const next = Outbox.applyToDraft(raw, said);
        if (next !== undefined) await c.sink.saveDraft(c.studyUid, next);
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

  // ---- closing ----

  const totalOf = (dirty) => dirty.measurements + (dirty.keyImages ? 1 : 0) + (dirty.report ? 1 : 0) + (dirty.objects || 0);

  // What closing the viewer would leave unsaved, for the question before it; "" when there is nothing: what is queued is safe. With
  // `onlyLost`: "" too when all of it is kept as a draft.
  function unsavedText({ onlyLost = false } = {}) {
    const c = ctx;
    if (!c || !c.everOffered) return "";
    const st = state();
    const n = totalOf(st.dirty);
    const lost = !canDraft(c) || c.newerDraft || c.unavailableShown || !!(c.lastError && c.lastError.kind === "draft") || c.unanswered.size > 0 || (!!st.dirty.objects && loose(c).length > 0);
    const said = [];
    if (c.saving || c.sending.size) said.push("Your work is being saved.");
    else if (n && (lost || !onlyLost)) {
      const it = n === 1 ? "it" : "them";
      said.push(`${plural(n, "change")} ${n === 1 ? "isn't" : "aren't"} saved. ${lost ? `Closing loses ${it}: no draft can be kept.` : `A draft keeps ${it} for the next time the study is opened.`}`);
    }
    const held = heldText([...parts.values()]);
    if (held) said.push(`${held}.`);
    return said.join(" ");
  }

  async function finishDraft(c) {
    if (ctx !== c || !canDraft(c)) return; // closed meanwhile: the closed study's draft stays
    // What is left (downloaded objects are not in the study's folder: flagged until they are), or the user's entry cleared.
    const said = noCopyNote(c);
    await inTime(c, writeDraft(c));
    if (ctx === c && !said && noCopyNote(c)) setStatus(c, c.status + noCopyNote(c));
  }

  async function runSave(c, only) {
    const selected = [...parts.values()].filter((p) => !only || only.includes(p.name));
    let toBuild = selected.filter((p) => changedOf(p).savable);
    const again = () => sentOf(c, c.me, only).filter((item) => item.object && (item.state === "failed" || (item.shown && Outbox.onItsWay(item))));
    // Only another user's held work: refused (never stored as this user's).
    const heldOnly = () => {
      const held = heldText(selected);
      if (!held) return null;
      setStatus(c, `Not saved: ${held}`);
      return emptyResult({ cancelled: true });
    };
    // Held work goes on to the identity: the user may be its owner again.
    if (!toBuild.length && !heldText(selected) && !again().length) {
      const result = emptyResult({ skipped: selected.flatMap((p) => (dirtyOf(p).unsavable ? skippedOf(p) : [])) });
      setStatus(c, describe(c, result, verbOf(c.sink)));
      await finishDraft(c);
      return result;
    }

    let who;
    try {
      who = await identityApi().ensure(c.identity, { doc: root.document });
    } catch (error) {
      if (stopped(c)) return emptyResult({ cancelled: true });
      if (error && error.name === "AbortError") {
        setStatus(c, "Not saved: no name was given");
        return emptyResult({ cancelled: true });
      }
      c.lastError = { kind: "identity", error };
      setStatus(c, `Not saved: ${msg(error)}`);
      return emptyResult();
    }
    if (ctx !== c) return emptyResult();
    c.names.set(who.key, String(who.name));
    const became = await becomeUser(c, who.key);
    if (ctx !== c) return emptyResult();
    // Naming oneself brought earlier unsaved work in (a merge): nothing is stored by this click, so none of it is stored
    // unseen; the user checks it and saves again.
    if (became.brought) {
      setStatus(c, `Not saved yet: your earlier unsaved work was brought in (${broughtText(became.brought)}); check it and save again`);
      return emptyResult({ cancelled: true });
    }
    // The user may have changed (the host's identity): what is theirs to save, again.
    toBuild = selected.filter((p) => changedOf(p).savable);
    if (!toBuild.length && !again().length) {
      const refused = heldOnly();
      if (refused) return refused;
      setStatus(c, describe(c, emptyResult(), verbOf(c.sink)));
      await finishDraft(c);
      return emptyResult();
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
      setStatus(c, `Not saved: ${msg(error)}`);
      return emptyResult();
    }
    // The user changed while this save waited (the host's identity, picked up by a metadata change): the fields are
    // theirs now, so nothing is built under the name this save started with.
    if (ctx !== c) return emptyResult();
    if (c.me !== who.key) {
      setStatus(c, "Not saved: the user changed while saving; save again");
      return emptyResult({ cancelled: true });
    }
    // From here to the sink nothing is waited for.
    if (stopped(c)) return emptyResult({ cancelled: true });

    const now = new Date();
    const build = { facts: factsOf(metadata), metadata, user: who.key, by: who.name, now, saveId: newSaveId(now) };
    const skipped = selected.filter((p) => !toBuild.includes(p) && dirtyOf(p).unsavable).flatMap(skippedOf);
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
    if (!failed.length && buildError) c.lastError = buildError;
    const result = { stored: res.stored, ...queued, failed, skipped };
    const { now: asItIs, late } = sinceAnswered(c, res.queued, result);
    let text = describe(c, asItIs, verbOf(c.sink)) + note + (looseNote(c) || noCopyNote(c));
    if (buildError) text += `; ${buildError.kind} could not be built (${msg(buildError.error)})`;
    setStatus(c, text);
    if (late) sayFailed(c);
    await finishDraft(c);
    return result;
  }

  // What store() queued may have arrived or failed while the objects joined the study. -> {now: `result` as it is now, late: how
  // many failed}
  function sinceAnswered(c, sops, result) {
    const arrivedNow = sops.filter((sop) => !c.out.has(sop));
    const queued = sops.filter((sop) => c.out.has(sop) && c.out.get(sop).state !== "failed");
    c.told = unsettled(c).length ? Math.max(0, c.told - arrivedNow.length) : 0;
    return { now: { ...result, stored: [...result.stored, ...arrivedNow], queued }, late: sops.length - arrivedNow.length - queued.length };
  }

  function hasSavable(only) {
    if (ctx && !only && failedSent(ctx).some((item) => item.object)) return true;
    for (const p of parts.values()) if ((!only || only.includes(p.name)) && dirtyOf(p).savable) return true;
    return false;
  }

  // Every save path ends through settle(c): it clears `saving` and wakes whenIdle() callers (a name change confirmed while
  // a save ran waits there, so records are never released under a save that is storing them).
  function settle(c) {
    c.saving = false;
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
          return ctx === c && hasSavable(want) ? save({ only: want }) : first;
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
        setStatus(c, `Not saved: ${msg(error)}`);
        return emptyResult();
      })
      .finally(() => {
        c.running = null;
        settle(c);
        if (ctx === c) notify();
      });
    return c.running;
  }

  const storeObjects = (objects, { supersedes } = {}) => storeOneOffs(objects, supersedes);

  // what: as storeThrough's.
  async function storeOneOffs(objects, supersedes, what) {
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
    noteFailures(c, encoded, failed, sup, []);
    const { now, late } = sinceAnswered(c, res.queued, { stored: res.stored, failed, skipped: [] });
    setStatus(c, describe(c, now, verbOf(c.sink)) + note + (looseNote(c) || noCopyNote(c)));
    if (late) sayFailed(c);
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
      setStatus(c, "The image was not saved: another save is running. Try again when it is done.");
      return emptyResult();
    }
    askPermission(c);
    c.saving = true;
    notify();
    try {
      return await saveImageNow(c, controller);
    } catch (error) {
      c.lastError = { kind: "sc", error };
      setStatus(c, `Not saved: ${msg(error)}`);
      return emptyResult();
    } finally {
      settle(c);
      if (ctx === c) notify();
    }
  }

  async function saveImageNow(c, controller) {
    let who;
    try {
      who = await identityApi().ensure(c.identity, { doc: root.document });
    } catch (error) {
      if (stopped(c)) return emptyResult({ cancelled: true });
      if (error && error.name === "AbortError") {
        setStatus(c, "Not saved: no name was given");
        return emptyResult({ cancelled: true });
      }
      throw error;
    }
    if (ctx !== c) return emptyResult();
    if (stopped(c)) return emptyResult({ cancelled: true });
    await becomeUser(c, who.key);
    if (ctx !== c) return emptyResult();
    await objectsReady(c);
    const e = entry();
    if (e && e.loadPromise) await unlessClosed(c, e.loadPromise);
    const metadata = currentMetadata();
    if (ctx !== c) return emptyResult();
    if (!metadata) throw new Error("the study is not loaded yet");
    const shot = await controller.captureRgb();
    if (ctx !== c) return emptyResult();
    if (!shot) {
      setStatus(c, "Not saved: there is no image to save");
      return emptyResult();
    }
    const built = objectsApi().buildSecondaryCapture({
      facts: factsOf(metadata), metadata, rgb: shot.rgb, width: shot.width, height: shot.height, source: shot.ref || undefined,
      by: who.name, user: who.key, now: new Date(),
    });
    const res = await storeOneOffs([built], []);
    if (res.stored.length) await finishDraft(c); // a download is kept in the draft: the files are not in the study folder yet
    return { stored: res.stored, ...(res.queued ? { queued: res.queued } : {}), failed: res.failed, skipped: [] };
  }

  // A frame pair's registration saved as a REG. A save that runs is waited for; another one-off save running refuses it.
  async function storeRegistration(record, { fixedInstances, movingInstances } = {}) {
    const c = ctx;
    if (!c || stopped(c, REGISTRATIONS) || !can("reg") || !isObj(record)) return false;
    if (!c.saving) askPermission(c);
    if (c.running) await c.running.catch(() => {});
    if (ctx !== c) return false;
    if (c.saving) {
      setStatus(c, "The registration was not saved: another save is running. Try again when it is done.");
      return false;
    }
    c.saving = true;
    notify();
    try {
      return await storeRegistrationNow(c, record, fixedInstances, movingInstances);
    } catch (error) {
      c.lastError = { kind: "reg", error };
      setStatus(c, `Not saved: ${msg(error)}`);
      return false;
    } finally {
      settle(c);
      if (ctx === c) notify();
    }
  }

  async function storeRegistrationNow(c, record, fixedInstances, movingInstances) {
    let who;
    c.namingRegistration = true;
    try {
      who = await identityApi().ensure(c.identity, { doc: root.document });
    } catch (error) {
      if (stopped(c, REGISTRATIONS)) return false;
      if (error && error.name === "AbortError") {
        setStatus(c, "Not saved: no name was given");
        return false;
      }
      throw error;
    } finally {
      c.namingRegistration = false;
    }
    if (ctx !== c) return false;
    await becomeUser(c, who.key);
    if (ctx !== c) return false;
    await objectsReady(c);
    const e = entry();
    if (e && e.loadPromise) await unlessClosed(c, e.loadPromise);
    const metadata = currentMetadata();
    if (ctx !== c) return false;
    if (!metadata) throw new Error("the study is not loaded yet");
    if (stopped(c, REGISTRATIONS)) return false;
    const O = objectsApi();
    const set = O.regSetOf(record.moving && record.moving.forUid, record.fixed && record.fixed.forUid);
    // The user's REG of the pair in the study, and the one this session stored (a host source without addObjects never lists it).
    const regs = c.regStored.get(`${who.key}\n${set}`);
    const supersedes = withHidden([...O.ownInForce(metadata, who.key, set).filter((o) => o.set === set).map((o) => o.sop), ...(regs ? [regs] : []), ...sentSet(who.key, set).map((item) => item.sop)]);
    const built = O.buildRegistration({
      facts: factsOf(metadata), metadata, record, fixedInstances: fixedInstances || [], movingInstances: movingInstances || [],
      by: who.name, user: who.key, supersedes, now: new Date(),
    });
    const res = await storeOneOffs([built], supersedes, REGISTRATIONS);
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
    const { handlers } = c.lastFailed;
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
    c.lastFailed = null;
    c.downloadFallback = false;
    if (res.failed.length) {
      const again = new Set(res.failed.map((f) => f.sopInstanceUid));
      c.lastFailed = { objects: objects.filter((o) => again.has(o.sopInstanceUid)), supersedes, handlers };
      c.lastError = { kind: res.failed[0].kind || "unknown", error: res.failed[0].error };
    }
    setStatus(c, describe(c, { stored: res.stored, failed: res.failed, skipped: [] }, "Downloaded") + note);
    await finishDraft(c);
    return res;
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
      setStatus(c, `The name was not changed: ${msg(error)}`);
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

  const DOWNLOADED_NOTE = "Downloaded \u2014 add the files to the study folder to keep them with it";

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
      const heldNote = heldBy.length ? `; ${heldBy.join(", ")}'s unsaved work is held on the page, not yours` : "";
      if (badge) {
        badge.textContent = total ? String(total) : heldBy.length ? "held" : "";
        badge.classList.toggle("dv-save-held", !!heldBy.length);
        badge.title = heldBy.length ? `${heldBy.join(", ")}'s unsaved work is held on the page, not yours` : "";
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
      button.title = (st.saving ? "Saving..." : total ? `Save ${plural(total, "change")} to the study` : "Save your work to the study") + heldNote;
      setHidden(downloadItem, !st.downloadFallback);
      setHidden(discardItem, !st.discardable);
      if (discardItem) {
        discardItem.setAttribute("aria-disabled", st.saving ? "true" : "false");
        if (st.discardable) discardItem.textContent = `Discard ${plural(st.discardable, "object")} that could not be stored\u2026`;
      }
      if (note) {
        // What failed after it was sent stays said until it is saved; what is on its way, until it is at the server.
        const failure = st.failures.length ? failedText(c) : "";
        const text = failure || (st.queued ? "Saving..." : st.downloaded ? DOWNLOADED_NOTE : "");
        note.textContent = text;
        const old = [...c.out.values()].some((item) => item.shown && Outbox.onItsWay(item)) ? ", some since the study was open before: Save sends those again" : "";
        note.title = failure || (st.queued ? `${plural(st.queued, "object")} on the way to the server${old}${looseNote(c)}` : "");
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
          nameItem.textContent = name ? (canRename() ? `Saving as ${name} \u00b7 Change\u2026` : `Saving as ${name}`) : "Set your name\u2026";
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
    listen(discardItem, () => {
      const ask = c.saving ? "" : discardQuestion(c);
      if (ask && typeof root.confirm === "function" && root.confirm(ask)) discardFailed();
    });
    listen(get("dv-save-toggle"), () => refresh());
    return {
      refresh,
      off() {
        for (const fn of on) fn();
        group.hidden = true;
      },
    };
  }

  // ---- lifecycle ----

  function init({ studyUid, studyStore, grid, source, sink, identity, setStatus: status, deps } = {}) {
    if (ctx) return true;
    if (!studyUid || !studyStore || !sink || typeof sink.store !== "function") return false;
    const d = isObj(deps) ? deps : {};
    ctx = {
      studyUid, studyStore, grid, source, sink, deps: d,
      identity: null,
      setStatus: typeof status === "function" ? status : defaultSetStatus,
      debounceMs: Number.isFinite(d.debounceMs) ? d.debounceMs : DEBOUNCE_MS,
      me: "",
      regStored: new Map(), // "<user>\n<set>" -> the REG this session stored last
      knownSops: new Set(),
      restored: new Set(),
      draft: null, // the restored draft entry: {user, parts, downloaded?}
      changedAt: 0, // when the session's work last changed (ms; 0: as restored, or nothing yet)
      previousReport: [], // earlier unsaved report versions a merge kept (the draft's previousReport)
      lastDraftError: null,
      names: new Map(), // user key -> display name, as the identity gave it
      held: new Map(), // part name -> {key, name}: its fields hold that user's unkept work (becomeUser)
      draftKey: null, // the draft entry this session restored or last wrote ("": before any name was known)
      untouched: new Set(), // other draft entries at open, never restored here
      // user key -> this tab's own content of that entry as it last wrote it or brought it in: what another tab wrote
      // since is told from it, record by record (see foreignOf)
      ownBase: new Map(),
      // user key -> what this tab removed from that entry since: {records: Map id -> sig, items: Map kiKey -> its counters}. Another
      // tab's unchanged copy of it is stale, not new work (foreignOf).
      ownRemoved: new Map(),
      draftChain: Promise.resolve(),
      draftTimer: null,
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
      tab: newTabId(), // whose changes are counted (record-versions.js)
      toldSeveral: new Set(), // the objects in force beside others that the reader was told of
      openLine: null, // the status line as the opening left it
      sayOnceLoaded: "",
      restoring: false,
      started: false,
      running: null,
      follow: null,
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
    const ids = identityApi();
    ctx.identity = identity || (ids && typeof ids.forSession === "function" ? ids.forSession() : null);
    const MS = measurementSave();
    if (MS && typeof MS.isActive === "function" && MS.isActive()) register(measurementPart());
    const KI = keyImagesApi();
    const kept = !!KI && ["isActive", "isOpen"].some((name) => typeof KI[name] === "function" && KI[name]());
    if (kept && typeof KI.fromMetadata === "function") register(keyImagesPart());
    const hooks = hooksApi();
    if (hooks && typeof hooks.add === "function") {
      for (const name of ["onMeasurementsChanged", "onKeyImagesChanged"]) ctx.offs.push(hooks.add(name, () => { scheduleDraft(true); notify(); }));
    }
    const doc = d.doc || root.document;
    if (doc && typeof doc.addEventListener === "function") {
      const c = ctx;
      const onChanged = (event) => {
        if (ctx !== c || !event || !event.detail || event.detail.studyInstanceUID !== c.studyUid) return;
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
      if (p.name === "measurements") dirty.measurements = d.savable + d.unsavable;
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

  function close() {
    const c = ctx;
    if (!c) return;
    // What changed in the last moment is written too: the work as it is now, after this returns.
    if (c.draftTimer) {
      cancel(c.draftTimer);
      c.draftTimer = null;
      if (canDraft(c) && !c.restoring) queueDraft(c, draftSnapshot(c));
    }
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
    tellDraft(c); // what it still held back
    c.sayClosed();
    for (const wake of c.idleWaiters.splice(0)) wake(); // a name change waiting on a save gives up
    parts.clear();
  }

  return {
    init,
    ready: () => (ctx && ctx.ready) || Promise.resolve(),
    state,
    save,
    storeObjects,
    saveImage,
    storeRegistration,
    user: () => (ctx ? ctx.me : ""),
    can,
    downloadInstead,
    changeName,
    register,
    part: (name) => parts.get(name) || null,
    changed: () => {
      // A part's own change, when it happens (the report's change time is the edit's, not the draft write's).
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
    },
    reportPart,
    unsavedText,
    discardHeld,
    discardFailed,
    flushDraft: () => writeDraft(),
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
        if (n && !ctx.saving) setStatus(ctx, `Saving was switched off: ${plural(n, "change")} not saved ${n === 1 ? "stays" : "stay"} on this page`);
      }
      notify();
    },
    isActive: () => !!ctx,
  };
});
