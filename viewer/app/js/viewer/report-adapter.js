/**
 * Viewer side of report smart references (#492, docs/diagnostic-reporting.md 10.2/10.3; task R1-08 #813): the object
 * the report editor (SBReportEditor, R1-04) is handed as `viewer`, plus the `?ref=` deep link (openDeepLink, used by R1-07's
 * viewer-reporting.js).
 *
 *   const viewer = SBReportAdapter.create({ grid, studyStore, currentStudyUid, getReportId? });
 *
 *   viewer.getViewState()                       -> view | null            the active pane's view (10.2)
 *   viewer.getActiveReference({id?, label?})    -> ref | null             the active pane's reference, no snapshot
 *   viewer.captureSnapshot()                    -> Promise<{blob, width, height} | null>   PNG of the pane, no HUD
 *   viewer.uploadSnapshot({blob, studyUid, view, reportId?, image?})   image: the source image's facts (X-SB-Image, R2-03)
 *                                               -> Promise<{snapshotId, md5, width, height, bytes}>
 *   viewer.captureReference({id?, label?, reportId?, embed?})
 *                                               -> Promise<ref | null>    reference + uploaded snapshot (kind "snapshot");
 *                                                                         without a picture (PDF/SR pane) the plain
 *                                                                         reference with embed false
 *   viewer.openReference(ref) / applyReference(ref) -> Promise<boolean>  shows ref in the active pane (a prior is
 *                                                                         loaded into it if it is the same patient)
 *   viewer.listReferences({studyUid?})          -> ref[]                  every pane's current reference, then key images
 *   viewer.listKeyImages(studyUid?)             -> ref[]                  KOS key images of the study (default: current),
 *                                                                         then the viewer's own marked ones (KeyImages.list)
 *   viewer.listPaneReferences()                 -> [{index, active, ref}] every pane showing something (R2-05 picker)
 *   viewer.captureReference({paneIndex})        captures that pane instead of the active one (R2-05)
 *   viewer.listDraftKeyImages(studyUid?)        -> ref[]                  the viewer's marked key images (KeyImages.list(), when loaded)
 *   viewer.referenceFromDrop({studyUid, seriesIndex}, {embed, reportId})
 *                                               -> Promise<ref | null>    a series-panel thumbnail dropped on the report: shown
 *                                                                         in the active pane, then referenced/captured (R2-05)
 *   viewer.onStudyChanged(cb)                   -> unsubscribe()          cb(studyUid) when the active pane's study changes
 *   viewer.snapshotPath(id)                     -> "/reporting/snapshots/<id>" (GET it with the session token)
 *   viewer.listMeasurements({studyUid?})        -> ref[]                  measurement/ROI references (#364, kind
 *                                                                         "measurement" | "roi") of the study (default:
 *                                                                         the active pane's), creation order; ref.id is the
 *                                                                         measurement's id. Arrows and text are not listed.
 *                                                                         measurement.gsps: the GSPS it was saved in (R3-02)
 *   viewer.getMeasurementReference(id, {refId?, label?})
 *                                               -> ref | null             one of them (a fresh refId when inserted twice)
 *   viewer.onMeasurementsChanged(cb)            -> unsubscribe()          cb(event, id, ref) on add/update/remove (ref: the
 *                                                                         removed measurement's reference, for "cited in the draft")
 *   viewer.onKeyImagesChanged(cb)               -> unsubscribe()          cb(event, ref) on add/remove (KeyImages.on)
 *   viewer.results()                            -> SBStudyWorkspace | null  the working set: status(), on(cb), flush(),
 *                                                                         saveToStudy() (#881, js/viewer/study-workspace.js)
 *
 *   SBReportAdapter.parseRefParam(location.search) -> {reportId, refId} | null
 *   SBReportAdapter.openDeepLink(viewer, location.search, {loadCanonical(reportId) -> Promise<canonical>})
 *                                               -> Promise<boolean>       finds the reference and opens it
 *
 * Nothing here runs unless reporting creates an adapter: the viewer without reporting is unchanged.
 * Classic script (global SBReportAdapter); needs view-state.js (SBViewState), measurements.js (SBMeasurements, for the
 * measurement methods; without it they return nothing) and, for uploads, utils.js's request().
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./view-state"), require("./measurements"));
  else root.SBReportAdapter = factory(root.SBViewState, root.SBMeasurements);
})(typeof globalThis !== "undefined" ? globalThis : this, function (ViewState, Measurements) {
  "use strict";

  const norm = (v) => String(Array.isArray(v) ? v[0] : v == null ? "" : v).trim();
  // Same rule as SurfaceManager.isSamePatient: PatientID and PatientBirthDate both present and equal.
  function isSamePatient(a, b) {
    const idA = norm(a && a.PatientID);
    const dobA = norm(a && a.PatientBirthDate);
    if (!idA || !dobA) return false;
    return idA === norm(b && b.PatientID) && dobA === norm(b && b.PatientBirthDate);
  }

  // A key-image descriptor (StudyStore.listKeyImageReferences) -> SBR-1 reference.
  function keyImageReference(d, n) {
    const ref = ViewState.buildReference({
      studyUid: d.studyUid, seriesUid: d.seriesUid, sopUid: d.sopUid, sopClass: d.sopClass,
      frameIndex: d.frameIndex, frameCount: d.frameCount, seriesNumber: d.seriesNumber, instanceNumber: d.instanceNumber,
      kind: d.frameCount > 1 ? "frame" : "instance",
    });
    ref.label = `Key image ${n}`;
    return ref;
  }

  // The facts the report GSPS needs about a snapshot's source image (#492 R2-03, docs/diagnostic-reporting.md 11.1): the API
  // has no per-instance pixel metadata, so they travel with the snapshot (header X-SB-Image). Image references only (not
  // MPR, documents, KOS); null when the pane's metadata does not have Rows/Columns.
  function sourceImageFacts(controller, ref) {
    if (!controller || !ref || (ref.kind !== "instance" && ref.kind !== "frame") || !ref.sop || (ref.view && ref.view.mpr)) return null;
    if (typeof controller.findInstanceMetadataBySop !== "function") return null;
    const md = controller.findInstanceMetadataBySop(ref.series, ref.sop);
    if (!md) return null;
    const first = (v) => {
      const x = Array.isArray(v) ? v[0] : v;
      const n = parseFloat(String(x === undefined || x === null ? "" : x).split("\\")[0]);
      return Number.isFinite(n) ? n : undefined;
    };
    const rows = first(md.Rows);
    const columns = first(md.Columns);
    if (!Number.isInteger(rows) || !Number.isInteger(columns) || rows < 1 || columns < 1 || rows > 65535 || columns > 65535) return null;
    const out = { rows, columns };
    const photometric = String(md.PhotometricInterpretation || "").trim().toUpperCase();
    if (/^[A-Z0-9_ ]{1,16}$/.test(photometric)) out.photometric = photometric;
    const slope = first(md.RescaleSlope);
    const intercept = first(md.RescaleIntercept);
    if (slope !== undefined && slope !== 0 && Math.abs(slope) <= 1e9) out.rescaleSlope = slope;
    if (intercept !== undefined && Math.abs(intercept) <= 1e9) out.rescaleIntercept = intercept;
    const type = String(md.RescaleType || "").trim();
    if (/^[A-Za-z0-9_ ]{1,16}$/.test(type)) out.rescaleType = type;
    if (typeof ref.sopClass === "string" && /^[0-9.]{1,64}$/.test(ref.sopClass)) out.sopClass = ref.sopClass;
    return out;
  }

  function create({ grid, studyStore, currentStudyUid, getReportId, request: requestFn, setStatus } = {}) {
    if (!grid || !studyStore) throw new Error("SBReportAdapter.create needs {grid, studyStore}");
    const currentUid = () => (typeof currentStudyUid === "function" ? currentStudyUid() : currentStudyUid) || grid.currentStudyUid || null;
    const status = (text) => {
      if (setStatus) setStatus(text);
      else if (typeof setStatusText === "function") setStatusText(text); // eslint-disable-line no-undef
    };
    const doRequest = (path, options) => {
      const fn = requestFn || (typeof request === "function" ? request : null); // eslint-disable-line no-undef
      if (!fn) throw new Error("no request() available");
      return fn(path, { isApi: true, ...options });
    };
    const layout = () => grid.layout || "1x1";
    const active = () => grid.activeController || null;
    // A pane by index (R2-05 picker), else the active one.
    const pane = (index) => (Number.isInteger(index) && grid.controllers && grid.controllers[index]) || active();

    const adapter = {
      getViewState() {
        const c = active();
        return c ? c.getViewState({ layout: layout() }) : null;
      },

      getActiveReference({ id, label, paneIndex } = {}) {
        const c = pane(paneIndex);
        return c ? c.getActiveReference({ id, label, layout: layout() }) : null;
      },

      async captureSnapshot(opts = {}) {
        const c = pane(opts.paneIndex);
        return c ? c.captureSnapshot(opts) : null;
      },

      async uploadSnapshot({ blob, studyUid, view, reportId, image } = {}) {
        if (!blob || !studyUid) throw new Error("uploadSnapshot needs {blob, studyUid}");
        const headers = { "Content-Type": "image/png" };
        if (view) headers["X-SB-View"] = JSON.stringify(view);
        if (image) headers["X-SB-Image"] = JSON.stringify(image);
        const rid = reportId !== undefined ? reportId : getReportId ? getReportId() : null;
        if (rid) headers["X-SB-Report"] = rid;
        return doRequest(`/reporting/studies/${encodeURIComponent(studyUid)}/snapshots`, { method: "POST", headers, body: blob });
      },

      async captureReference({ id, label, reportId, embed = true, paneIndex } = {}) {
        const ref = adapter.getActiveReference({ id, label, paneIndex });
        if (!ref) return null;
        const shot = embed ? await adapter.captureSnapshot({ paneIndex }) : null;
        if (!shot) return { ...ref, embed: false };
        // Filed under the report's study (this page's), also for a pane showing a prior: the snapshot belongs to the
        // report (the server checks X-SB-Report against the study, and the PDF/SC only use the report study's snapshots).
        const image = sourceImageFacts(pane(paneIndex), ref);
        const out = await adapter.uploadSnapshot({ blob: shot.blob, studyUid: currentUid() || ref.study, view: ref.view, reportId, image });
        return {
          ...ref,
          kind: "snapshot",
          snapshot: { id: out.snapshotId, md5: out.md5, width: out.width, height: out.height },
          embed: true,
        };
      },

      async openReference(ref) {
        const c = active();
        if (!c || !ref) return false;
        const studyUid = ref.study || currentUid();
        if (!studyUid) return false;
        if (!c.studyEntry || c.studyEntry.studyInstanceUID !== studyUid) {
          let entry = studyStore.getEntry(studyUid);
          if (!entry || !entry.loaded) entry = await studyStore.getOrLoadStudy(studyUid);
          const current = currentUid() ? studyStore.getEntry(currentUid()) : null;
          // Patient safety: a reference only ever opens a study of the patient this viewer was opened for.
          if (current && current.studyInstanceUID !== studyUid && !isSamePatient(current.metadata, entry && entry.metadata)) {
            status("Not opened: the referenced study is for a different patient");
            return false;
          }
          const list = (entry && entry.seriesList) || [];
          let seriesIndex = ref.sop ? list.findIndex((s) => (s.instances || []).some((i) => i.sopInstanceUID === ref.sop)) : -1;
          if (seriesIndex < 0 && ref.series) seriesIndex = list.findIndex((s) => s.seriesInstanceUID === ref.series);
          await grid.activateSeriesInPane(grid.activeIndex, studyUid, Math.max(0, seriesIndex));
        }
        return c.applyViewState(ref);
      },

      listKeyImages(studyUid) {
        const uid = studyUid || currentUid();
        if (!uid || typeof studyStore.listKeyImageReferences !== "function") return [];
        const saved = studyStore.listKeyImageReferences(uid).map((d, i) => keyImageReference(d, i + 1));
        // Key images marked in this viewer (#371, key-images.js KeyImages.list), after those in the study.
        const KI = typeof KeyImages !== "undefined" ? KeyImages : null; // eslint-disable-line no-undef
        const unsaved = KI && KI.isActive && KI.isActive() ? KI.list(uid) : [];
        const seen = new Set(saved.map((r) => `${r.sop}:${r.frame || 0}`));
        return [...saved, ...unsaved.filter((r) => !seen.has(`${r.sop}:${r.frame || 0}`))];
      },

      listPaneReferences() {
        const controllers = grid.controllers || [];
        const act = active();
        return controllers
          .map((c, index) => ({ index, active: c === act, ref: c.getActiveReference({ layout: layout() }) }))
          .filter((p) => p.ref);
      },

      listDraftKeyImages(studyUid) {
        const K = typeof globalThis !== "undefined" ? globalThis.KeyImages : null;
        if (!K || typeof K.list !== "function") return [];
        const uid = studyUid || currentUid();
        let items = [];
        try {
          items = K.list(uid) || [];
        } catch (err) {
          return [];
        }
        return items.filter((r) => r && (!r.study || !uid || r.study === uid));
      },

      async referenceFromDrop(payload, { embed = true, reportId } = {}) {
        if (!payload || !payload.studyUid || !Number.isInteger(payload.seriesIndex)) return null;
        const current = currentUid() ? studyStore.getEntry(currentUid()) : null;
        let entry = studyStore.getEntry(payload.studyUid);
        if (!entry || !entry.loaded) entry = await studyStore.getOrLoadStudy(payload.studyUid);
        if (current && current.studyInstanceUID !== payload.studyUid && !isSamePatient(current.metadata, entry && entry.metadata)) {
          status("Not inserted: the series is from a different patient");
          return null;
        }
        await grid.activateSeriesInPane(grid.activeIndex, payload.studyUid, payload.seriesIndex);
        return embed ? adapter.captureReference({ reportId, embed: true }) : adapter.getActiveReference();
      },

      listReferences({ studyUid } = {}) {
        const panes = (grid.controllers || [])
          .map((c) => c.getActiveReference({ layout: layout() }))
          .filter(Boolean)
          .filter((ref) => !studyUid || ref.study === studyUid);
        return [...panes, ...adapter.listKeyImages(studyUid)];
      },

      onStudyChanged(cb) {
        let last = active() && active().studyEntry ? active().studyEntry.studyInstanceUID : null;
        const previous = grid.onPanesChanged;
        let subscribed = true;
        grid.onPanesChanged = function onPanesChangedWithReport() {
          if (previous) previous.apply(this, arguments);
          if (!subscribed) return;
          const c = active();
          const uid = c && c.studyEntry ? c.studyEntry.studyInstanceUID : null;
          if (uid !== last) {
            last = uid;
            try {
              cb(uid);
            } catch (err) {
              console.error(err);
            }
          }
        };
        return () => {
          subscribed = false;
        };
      },

      snapshotPath(id) {
        return `/reporting/snapshots/${encodeURIComponent(id)}`;
      },

      // ---- measurements (#364) ----

      listMeasurements({ studyUid } = {}) {
        const store = measurementStore();
        const uid = studyUid || (active() && active().studyEntry ? active().studyEntry.studyInstanceUID : null) || currentUid();
        if (!store || !Measurements || !uid) return [];
        return store
          .list({ studyUid: uid })
          .map((record) => measurementRef(record))
          .filter(Boolean);
      },

      getMeasurementReference(id, { refId, label } = {}) {
        const store = measurementStore();
        const record = store && Measurements ? store.get(id) : null;
        return record ? measurementRef(record, { id: refId, label }) : null;
      },

      onMeasurementsChanged(cb) {
        const store = measurementStore();
        if (!store || typeof cb !== "function") return () => {};
        return store.on((event, record) => {
          try {
            const removed = event === "remove" && record && Measurements ? measurementRef(record) : null;
            cb(event, record && record.id, removed);
          } catch (err) {
            console.error(err);
          }
        });
      },

      onKeyImagesChanged(cb) {
        const KI = typeof KeyImages !== "undefined" ? KeyImages : null; // eslint-disable-line no-undef
        return KI && KI.isActive() && typeof cb === "function" ? KI.on(cb) : () => {};
      },

      results() {
        const W = typeof SBStudyWorkspace !== "undefined" ? SBStudyWorkspace : null; // eslint-disable-line no-undef
        return W && W.isActive() ? W : null;
      },
    };

    function measurementStore() {
      return typeof studyStore.getMeasurementStore === "function" ? studyStore.getMeasurementStore() : null;
    }

    // The record's reference, with the grid's layout in its view (the pane does not know the layout).
    function measurementRef(record, opts = {}) {
      const view = record.view ? { ...record.view, layout: layout() } : undefined;
      return Measurements.toReference(record, { ...opts, view });
    }
    adapter.applyReference = adapter.openReference;
    return adapter;
  }

  // `?ref=<reportId>:<refId>` (viewer-reporting.js, R1-07) -> load that report's canonical form (the caller's loader, e.g. the reports
  // API) -> open the reference. Resolves false when there is no (valid) parameter or the reference is not in the report.
  async function openDeepLink(viewer, search, { loadCanonical } = {}) {
    const parsed = ViewState.parseRefParam(search);
    if (!parsed || !viewer || typeof loadCanonical !== "function") return false;
    const canonical = await loadCanonical(parsed.reportId);
    const ref = ViewState.findReference(canonical, parsed.refId);
    return ref ? viewer.openReference(ref) : false;
  }

  return {
    create,
    openDeepLink,
    isSamePatient,
    keyImageReference,
    parseRefParam: ViewState.parseRefParam,
    formatRefParam: ViewState.formatRefParam,
    findReference: ViewState.findReference,
  };
});
