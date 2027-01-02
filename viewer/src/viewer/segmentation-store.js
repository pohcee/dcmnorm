/**
 * The segmentations of the session's studies: which there are, what is read of them, which images they are of and what of them is
 * shown. One per session (viewer-main.js), at DV.segmentations.
 *
 *   records(studyUid)            -> the study's segmentations, in the order of its series list
 *   shownFor(studyUid, image)    -> [{record, plane, matrix}] to draw over a frame of an image (planeFor's image), the first the lowest. What
 *                                   isn't read yet is asked for, the frame's own plane first; on() tells when it has come
 *   openSeries(grid, controller, studyUid, seriesIndex)   the reader chose a segmentation in the series list -> whether it is shown
 *   goTo(ref), setVisible(ref, visible), setStyle(change), list(studyUid)
 *   on(fn) -> off                fn({changes, draw}): changes [{segmentation, segment?, what, by, frames?}]; draw: only the pixels are other
 *
 * record {id, studyUid, seriesUid, sop, title, state, problem, model, visible, style...}
 *   state: "listed" (nothing read), "reading" (its header), "ready", "failed" (problem says why, in words), "unshown" (a kind of object
 *   that the viewer can't show, or a source that can't read one)
 * A segment is named by its uid, a segmentation by its id: the SOP Instance UID of one that was read.
 *
 * An RT Structure Set has `contours` too (segmentation-contours.js), which is what is drawn on an image; the model has their insides as pixels, for
 * all else. Its grid is that of the images, so it is made anew when those are others (`structures`: what the file says).
 *
 * One of a slide has `slide` (segmentation-slide.js): {levels: [{model, reader, sop, ids}], references}. The levels are the files of one pyramid, the largest
 * first, whose model is the record's; they share their segments. onSlide() gives what to draw. Only what a view needs is read.
 * Surfaces (segmentation-surfaces.js, model.isSurfaces) lie in the patient, on no image: shownFor() gives the lines in which an image's plane cuts them.
 * Slide annotations are one of those whose model has shapes in place of pixels (segmentation-shapes.js, model.isShapes), read whole.
 *
 * A file can hold thousands of frames. The header says what they are of; the pixels of a plane are read when it is shown, and then the
 * others from there outwards, so that a slice that comes next is there already.
 */
(function (DV) {
  "use strict";
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const M = typeof DVSegmentationModel !== "undefined" ? DVSegmentationModel : require("./segmentation-model.js");

  const STYLE_KEY = "dv-viewer-segments";
  const MODES = ["both", "outline", "fill"];
  const DEFAULT_STYLE = Object.freeze({ mode: "both", width: 2, opacity: 0.35 });
  const MAX_BYTES = 512 * 1024 * 1024; // of tiles, all segmentations together
  const OUR_SERIES = ["Segmentations", "Structure Sets", "Slide Annotations", "Surface Segmentations"]; // src/core/objects/common.js SERIES
  const BATCH_FRAMES = 24; // frames asked for at once
  const BATCHES = 2; // requests of one file on their way

  const MAX_WHOLE_FRAMES = 4096; // of a slide's segmentation that is read whole when the panel wants its sizes

  const whyNoImages = (record) => record.whyNot || t("The images it belongs to are not in this study");
  // What goTo gives where the reader has chosen another series for the pane before the images were there: that one stays, and it is no failure.
  const MOVED_ON = "moved on";
  const isOther = (pane, series) => !!pane.selectedSeries && pane.selectedSeries.seriesInstanceUID !== series.seriesInstanceUID;
  const SAME_MM = 0.05; // how much further from a plane an image may be and count as at the same place

  const ROOM = 50; // pixels of a slide around its shapes, when they are gone to: a point has no size

  const FILL_LINES = 64; // regions on an image whose inside is asked for at once

  const SEG_CLASSES = new Set(["1.2.840.10008.5.1.4.1.1.66.4", "1.2.840.10008.5.1.4.1.1.66.7"]);
  const STRUCTURES = "1.2.840.10008.5.1.4.1.1.481.3"; // RT Structure Set
  const ANNOTATIONS = "1.2.840.10008.5.1.4.1.1.91.1"; // Microscopy Bulk Simple Annotations

  const SURFACES = "1.2.840.10008.5.1.4.1.1.66.5"; // Surface Segmentation

  const slides = () => (typeof DVSegmentationSlide !== "undefined" ? DVSegmentationSlide : require("./segmentation-slide.js")); // eslint-disable-line no-undef

  const shapes = () => (typeof DVSegmentationShapes !== "undefined" ? DVSegmentationShapes : require("./segmentation-shapes.js")); // eslint-disable-line no-undef

  const surfaces = () => (typeof DVSegmentationSurfaces !== "undefined" ? DVSegmentationSurfaces : require("./segmentation-surfaces.js")); // eslint-disable-line no-undef

  let givenId = 0;
  const coded = (code, message) => Object.assign(new Error(message), { code });

  const text = (value) => {
    const v = Array.isArray(value) ? value[0] : value;
    if (v && typeof v === "object") return text(v.Value || v.Alphabetic || "");
    return v == null ? "" : String(v).trim();
  };

  /** The frame `frame` of an image as planeFor (segmentation-model.js) takes it, from the instance's metadata. */
  function imageOf(sop, frame, metadata) {
    const { iop, ipp, spacing } = DV.plgFrameGeometry ? DV.plgFrameGeometry(metadata, frame) : { iop: [], ipp: [], spacing: [] };
    const hasGeometry = iop.length >= 6 && ipp.length >= 3 && spacing[0] > 0 && spacing[1] > 0;
    return {
      sop, frame,
      rows: Number(metadata && metadata.Rows) || 0, columns: Number(metadata && metadata.Columns) || 0,
      frameOfReference: text(metadata && metadata.FrameOfReferenceUID) || null,
      geometry: hasGeometry ? { position: ipp.slice(0, 3), row: iop.slice(0, 3), column: iop.slice(3, 6), spacing: spacing.slice(0, 2) } : null,
    };
  }

  function dateOf(record) {
    const { date, time } = (record.model && record.model.origin) || {};
    if (!date) return "";
    const day = typeof DVDateFormat !== "undefined" ? DVDateFormat.format(date) : date;
    return time && time.length >= 4 ? `${day} ${time.slice(0, 2)}:${time.slice(2, 4)}` : day;
  }

  class SegmentationStore {
    constructor({ source, studyStore, grid = null, storage = null, setStatus = () => {} }) {
      Object.assign(this, { source, studyStore, grid, storage, setStatus });
      this._studies = new Map(); // study uid -> [record]
      this._listed = new Set(); // the studies whose series list was gone through
      this._listeners = new Set();
      this._waiting = new Set(); // who waits for the next change
      this._changes = [];
      this._telling = false;
      this.closed = false;
      this.mine = new Map(); // setMine
      this._joined = new Map(); // SOP Instance UID of a smaller level -> the record it is a part of
      this._series = new WeakMap(); // _framesOf
      this.deleted = new Set(); // records whose stored object is to go with the next save, or has gone
      this.style = { ...DEFAULT_STYLE, ...this._readStyle() };
      this._onStudy = (event) => event.detail && this.refresh(event.detail.studyInstanceUID);
      if (typeof document !== "undefined") document.addEventListener("dv:study-metadata-changed", this._onStudy);
    }

    close() {
      this.closed = true;
      if (typeof document !== "undefined") document.removeEventListener("dv:study-metadata-changed", this._onStudy);
      this._listeners.clear();
      this._studies.clear();
      for (const go of this._waiting) go(); // each looks whether it is closed
      this._waiting.clear();
    }

    /** The kind of instance (study-store.js classifyInstanceKind) that this is the store of. parametric-map-store.js has another. */
    get kind() {
      return "segmentation";
    }

    // Also one that is shown as the plain frames that it has.
    _isMine(inst) {
      const isPlain = DV.plainSegmentations && DV.plainSegmentations.has(inst.sopInstanceUID);
      return inst.kind === this.kind || (isPlain && DV.classifyInstanceKind({ SOPClassUID: inst.sopClassUID }) === this.kind);
    }

    // Off, as anything that covers an image: the reader or the host turns it on (config.segmentation.shown: on from the start).
    get startsShown() {
      return !!(DV.viewerConfig && DV.viewerConfig.segmentation && DV.viewerConfig.segmentation().shown);
    }

    get canRead() {
      return !!this.source && (typeof this.source.can !== "function" || this.source.can("segmentations"));
    }

    // ---- who listens ----

    on(fn) {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }

    // At once: what is drawn is another. `changes` are told together with it.
    _tell(changes = []) {
      if (this.closed) return;
      for (const fn of [...this._listeners]) {
        try {
          fn({ changes, draw: !changes.length });
        } catch (error) {
          console.error("[viewer] a listener of the segmentations failed", error);
        }
      }
    }

    /** What was done, told by the one who did it (segmentation-edit.js). */
    changed(changes) {
      this._tell(changes);
    }

    /** Pixels are others while they are being drawn: the panes draw them with the next frame. */
    redraw() {
      if (this._redrawing) return;
      this._redrawing = true;
      window.requestAnimationFrame(() => {
        this._redrawing = false;
        this._tell();
      });
    }

    // ---- which there are ----

    /** One that was made here, not read from the study. */
    addOwn(record) {
      const list = this._listOf(record.studyUid);
      if (!list.includes(record)) list.push(record);
      this.deleted.delete(record);
      record.isRemoved = false;
      if (this.baseOf(record)) this.refresh(record.studyUid);
    }

    /** `isDeleted`: the reader deleted it, and with it what is in the study of it. */
    removeOwn(record, { isDeleted = false } = {}) {
      const list = this._listOf(record.studyUid);
      if (list.includes(record)) list.splice(list.indexOf(record), 1);
      if (isDeleted && this.baseOf(record)) this.deleted.add(record);
      record.isRemoved = isDeleted;
      if (this.baseOf(record)) this.refresh(record.studyUid);
    }

    /** The extension is gone: what it made is the reader's from now on. */
    releaseOwner(owner) {
      const its = this.all().filter((r) => r.model && r.model.extension === owner);
      for (const record of its) record.model.extension = null;
      if (its.length) this._tell();
    }

    /** The object that the next save of a record replaces: what it was saved as last, or was made from. "" none. */
    baseOf(record) {
      return record.savedAs || record.from || "";
    }

    hasPixels(record) {
      const { model } = record;
      if (model.isShapes) return model.hasShapes;
      if (model.isSurfaces) return model.hasMeshes;
      if (!record.pixels || record.pixels.version !== model.version) {
        const isFull = (tile) => (typeof tile.v === "number" ? tile.v > 0 : tile.v.some((v) => v > 0));
        const any = model.layers.some((layer) => [...layer.planes.values()].some((tiles) => [...tiles.values()].some(isFull)));
        record.pixels = { version: model.version, any };
      }
      return record.pixels.any;
    }

    /** Whether what is here of the reader's own is another than what was saved: also that nothing is left of it. */
    needsSave(record) {
      if (!record.isOwn || !record.model || record.model.readOnly || record.model.isKeptElsewhere) return false;
      if (this.deleted.has(record) || !this.hasPixels(record)) return !!this.baseOf(record) && !record.savedIsEmpty;
      return record.savedVersion !== record.model.version;
    }

    /** `sop` is the record as it was in `version`; isEmpty: a tombstone, nothing is left of it. */
    setSaved(record, sop, { version = null, isEmpty = false } = {}) {
      const base = this.baseOf(record);
      if (base && base !== sop) record.past = [...new Set([...(record.past || []), base])];
      Object.assign(record, { savedAs: sop, savedVersion: isEmpty ? null : version, savedIsEmpty: isEmpty });
    }

    // Objects of which the reader has the later version here, or has it on its way.
    _replaced() {
      return new Set([...this.all().filter((r) => r.isOwn), ...this.deleted].flatMap((r) => [this.baseOf(r), ...(r.past || [])]).filter(Boolean));
    }

    /** `mine`: Map of the reader's own objects in the study (SOP Instance UID -> the segmentation's id), told by segmentation-part.js. */
    setMine(mine) {
      const same = mine.size === this.mine.size && [...mine].every(([sop, id]) => this.mine.get(sop) === id);
      this.mine = mine;
      if (!same) this._tell();
    }

    /** The study's list as its metadata has it now. Of what is read of one that stays, all stays. */
    refresh(studyUid) {
      const entry = this.studyStore.getEntry(studyUid);
      if (entry && entry.seriesList) this._listed.add(studyUid);
      this._followImages();
      const known = new Map((this._studies.get(studyUid) || []).map((r) => [r.id, r]));
      const list = [];
      const replaced = this._replaced();
      for (const series of (entry && entry.seriesList) || []) {
        for (const inst of series.instances || []) {
          if (!this._isMine(inst)) continue;
          const id = inst.sopInstanceUID;
          if (replaced.has(id) || this._joined.has(id)) continue;
          list.push(known.get(id) || this._newRecord(studyUid, series, inst));
          known.delete(id);
        }
      }
      for (const [id, record] of known) if (record.isOwn) list.push(record) && known.delete(id);
      this._studies.set(studyUid, list);
      if (known.size) this._tell([...known.keys()].map((segmentation) => ({ segmentation, what: "removed", by: "code" })));
      else this._tell();
      return list;
    }

    // Structure sets lie on the images that are here: when those are others, they are placed anew.
    _followImages() {
      const images = this._imagesOfStudies();
      const of = [images, ...[...this._studies.keys()].map((uid) => (this.studyStore.getEntry(uid) || {}).metadata)];
      const isSame = this._imagesSeen && of.length === this._imagesSeen.length && of.every((v, i) => v === this._imagesSeen[i]);
      if (!isSame) for (const record of this.all()) this._placeAnew(record);
      this._imagesSeen = of;
      for (const record of this.all()) {
        if (!record.structures || record.isOwn) continue;
        if (record.imagesSeen !== images && !this._takeStructures(record, record.structures) && !record.model) Object.assign(record, { state: "failed", problem: whyNoImages(record) });
      }
    }

    _newRecord(studyUid, series, inst) {
      const isStructures = inst.sopClassUID === STRUCTURES;
      const isAnnotations = inst.sopClassUID === ANNOTATIONS;
      const isSurfaces = inst.sopClassUID === SURFACES;
      const isSeg = SEG_CLASSES.has(inst.sopClassUID) || isStructures || isAnnotations || isSurfaces;
      const state = isSeg && this.canRead ? "listed" : "unshown";
      return {
        id: inst.sopInstanceUID, studyUid, seriesUid: series.seriesInstanceUID, sop: inst.sopInstanceUID, sopClass: inst.sopClassUID,
        seriesNumber: series.seriesNumber, title: series.seriesDescription || "", state, visible: this.startsShown, model: null, isOwn: false,
        problem: state === "listed" ? "" : isSeg ? t("This source can't show segmentations") : t("This kind of segmentation can't be shown yet"),
        loading: null, isStructures, isAnnotations, isSurfaces, seriesTitle: series.seriesDescription || "",
      };
    }

    records(studyUid) {
      if (!this._listed.has(studyUid)) {
        const entry = this.studyStore.getEntry(studyUid);
        if (!entry || !entry.seriesList) return this._studies.get(studyUid) || [];
        this.refresh(studyUid);
      }
      return this._studies.get(studyUid);
    }

    // To add to: also of a study that isn't read yet (a draft's).
    _listOf(studyUid) {
      this.records(studyUid);
      if (!this._studies.has(studyUid)) this._studies.set(studyUid, []);
      return this._studies.get(studyUid);
    }

    /** All records there are, of any study. */
    all() {
      return [...this._studies.values()].flat();
    }

    record(id) {
      return this.all().find((r) => r.id === id) || null;
    }

    /** The record that has the file `sop` as another level of its pyramid, or null. */
    joinedInto(sop) {
      return this._joined.has(sop) ? this.record(this._joined.get(sop)) : null;
    }

    find(ref) {
      const record = ref && this.record(ref.segmentation);
      const segment = record && record.model && ref.segment ? record.model.segment(ref.segment) : null;
      return record && (segment || !ref.segment) ? { record, segment } : null;
    }

    /** Objects have other content, or are gone: what was read of them isn't theirs any more. */
    replaced(sops) {
      let any = false;
      for (const record of this.all()) {
        const files = [record.sop, ...((record.slide && record.slide.levels) || []).map((l) => l.sop)];
        if (record.isOwn || !files.some((sop) => sops.has(sop)) || record.state === "unshown") continue;
        if (record.slide) this._leaveSlide(record);
        Object.assign(record, { model: null, state: "listed", problem: "", loading: null, contours: null, structures: null, unknown: null });
        any = true;
      }
      if (any) this._tell();
    }

    // ---- reading ----

    /**
     * Reads one that isn't in the study: the bytes of an object that code hands over, as a Blob. -> its record, which isn't in the list yet. A refusal is
     * an error with a code.
     */
    async readGiven(blob, { studyUid, extension = null }) {
      const id = `given-${++givenId}`;
      const record = this._newRecord(studyUid, { seriesInstanceUID: "", seriesNumber: null }, { sopInstanceUID: id, sopClassUID: [...SEG_CLASSES][0] });
      Object.assign(record, { id, sop: null, visible: true, isOwn: true, isGiven: true, given: { id, readable: { kind: "file", file: blob } }, savedVersion: null });
      if (record.state !== "listed") throw coded("DV_SEG_ENCODING", record.problem);
      let d;
      const annotations = await this.source.wsRequest("studies.annotations", this._idsOf(record)).catch(() => null); // refused for any other object
      const meshes = annotations ? null : await this.source.wsRequest("studies.surfaces", this._idsOf(record)).catch(() => null); // the same
      const structures = annotations || meshes ? null : await this.source.wsRequest("studies.structureSet", this._idsOf(record)).catch(() => null); // refused for any other object
      try {
        const whole = annotations || meshes || structures;
        d = whole ? whole.description : await this.source.wsRequest("studies.segmentation", this._idsOf(record));
        if (!whole && !d.layout) throw new Error(d.problem || "it doesn't say where its frames are");
      } catch (error) {
        throw coded("DV_SEG_ENCODING", `it can't be read: ${(error && error.message) || error}`);
      }
      const entry = this.studyStore.getEntry(studyUid);
      const patient = text(entry && entry.metadata && entry.metadata.PatientID);
      if (d.patientId && patient && d.patientId !== patient) throw coded("DV_SEG_GRID", "it is of another patient");
      if (annotations) this._takeShapes(record, annotations);
      else if (meshes) this._takeSurfaces(record, meshes);
      else if (!structures) this._take(record, d);
      else if (!this._takeStructures(record, structures)) throw coded("DV_SEG_GRID", "the images it belongs to are not in the studies that are open");
      record.model.extension = extension;
      return record;
    }

    _idsOf(record) {
      return { studyInstanceUID: record.studyUid, seriesInstanceUID: record.seriesUid, sopInstanceUID: record.sop || "", ...(record.given ? { given: record.given } : {}) };
    }

    /** Reads the header of a segmentation. -> the record, whatever came of it */
    describe(record) {
      if (record.state !== "listed") return record.describing || Promise.resolve(record);
      record.state = "reading";
      const ids = this._idsOf(record);
      const mine = (record.describing = this.source
        .wsRequest(record.isStructures ? "studies.structureSet" : record.isAnnotations ? "studies.annotations" : record.isSurfaces ? "studies.surfaces" : "studies.segmentation", ids)
        .then((d) => {
          if (this.closed || record.describing !== mine) return record;
          if (record.isStructures) {
            if (!this._takeStructures(record, d)) Object.assign(record, { state: "failed", problem: whyNoImages(record) });
            this._tell(record.state === "ready" ? [{ segmentation: record.id, what: "added", by: "code" }] : []);
            return record;
          }
          if (record.isAnnotations || record.isSurfaces) {
            if (record.isSurfaces) this._takeSurfaces(record, d);
            else this._takeShapes(record, d);
            this._tell([{ segmentation: record.id, what: "added", by: "code" }]);
            return record;
          }
          if (!d.layout) throw Object.assign(new Error(d.problem || "it doesn't say where its frames are"), { isOfFile: true });
          this._take(record, d);
          this._tell([{ segmentation: record.id, what: "added", by: "code" }]);
          return record;
        })
        .catch((error) => {
          if (this.closed || record.describing !== mine) return record;
          console.warn(`[viewer] the segmentation ${record.sop} could not be read`, error && error.message ? error.message : error);
          record.state = "failed";
          record.problem = t("It can't be shown: {reason}", { reason: (error && error.message) || String(error) });
          this._tell();
          return record;
        }));
      return mine;
    }

    // A series that the viewer saved is of all segmentations.
    _nameOf(record, d, own) {
      return (OUR_SERIES.includes(record.title) && own ? own : record.title) || d.seriesDescription || own || d.contentLabel || t("Segmentation");
    }

    // ---- RT Structure Sets ----

    // The images that a structure set was drawn on: {grid, on, count}, or null and record.whyNot says why. The series that it names most, else one in its frame of reference.
    _gridOfStructures(record, { description: d, points, offsets }) {
      const entries = [record.studyUid, ...this._studies.keys()].filter((uid, i, all) => all.indexOf(uid) === i).map((uid) => this.studyStore.getEntry(uid)).filter((e) => e && e.seriesList);
      const named = new Set(d.references.map((r) => r.sopInstanceUid));
      const all = entries.flatMap((entry) => entry.seriesList.filter((series) => !series.slide).map((series) => {
        const instances = DV.getSeriesImageInstances(series);
        return { entry, series, instances, hits: instances.filter((i) => named.has(i.sopInstanceUID)).length };
      })).filter((s) => s.instances.length && (s.hits || s.entry.studyInstanceUID === record.studyUid));
      const frames = new Set([d.frameOfReferenceUid, ...d.rois.map((r) => r.frameOfReferenceUid)].filter(Boolean));
      let best = null;
      record.whyNot = "";
      for (const { entry, series, instances, hits } of all.sort((a, b) => b.hits - a.hits)) {
        if (best && hits < best.hits) break;
        const images = instances.flatMap((inst) => {
          const metadata = DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID);
          return Array.from({ length: DV.getFrameCountForInstance(inst) }, (_, frame) => imageOf(inst.sopInstanceUID, frame, metadata));
        }).filter((image) => image.geometry);
        const inFrame = images.filter((image) => frames.has(image.frameOfReference));
        const grid = DV.segmentationGridOf(inFrame);
        if (!grid || grid.kind !== "planes") {
          if (M.sharedPlanes({ planes: inFrame }).size) record.whyNot ||= t("Its images are of a series with several at one place, as a 4D scan has: contours aren't shown on those");
          else if (hits && images.length && !inFrame.length) record.whyNot ||= t("The images that it names are in another frame of reference: its contours aren't shown on them");
          continue;
        }
        const contours = DVSegmentationContours.fromStructureSet({ description: d, points, offsets }, { id: record.id, title: "", grid }); // eslint-disable-line no-undef
        const found = { hits, off: contours.off, elsewhere: contours.elsewhere, grid, on: { study: entry.studyInstanceUID, series: series.seriesInstanceUID } };
        // Of several in one frame of reference, that with the most contours on its images.
        if (!best || found.elsewhere < best.elsewhere || (found.elsewhere === best.elsewhere && found.off < best.off)) best = found;
        if (hits && !best.off && !best.elsewhere) break;
      }
      return best;
    }

    // -> whether its images are here
    _takeStructures(record, structures) {
      const { description: d } = structures;
      const at = this._gridOfStructures(record, structures);
      record.structures = structures;
      record.imagesSeen = this._imagesOfStudies();
      if (!at) return false;
      const lies = at.grid.planes.map((p) => p.sources.map((s) => `${s.sop}/${s.frame}`).join()).join();
      if (record.model && record.liesOn === lies) return true;
      const looks = new Map(record.model ? record.model.segments.map(({ number, color, opacity, visible }) => [number, { color, opacity, visible }]) : []);
      record.liesOn = lies;
      const title = this._nameOf({ ...record, title: record.seriesTitle }, d, d.structureSetName || d.contentDescription);
      const { model, contours, off, elsewhere } = DVSegmentationContours.fromStructureSet(structures, { id: record.id, title, grid: at.grid, on: at.on }); // eslint-disable-line no-undef
      for (const segment of model.segments) Object.assign(segment, looks.get(segment.number));
      const problem = [
        elsewhere ? tn("{n} region is in another frame of reference than the images and isn't shown", "{n} regions are in another frame of reference than the images and aren't shown", elsewhere) : "",
        off ? tn("{n} contour is on none of the images", "{n} contours are on none of the images", off) : "",
      ].filter(Boolean).join(". ");
      Object.assign(record, {
        model, contours, title, state: "ready", problem, kind: "rtstruct", warnings: d.warnings || [], patientId: d.patientId || "",
        loading: { left: new Map(), coming: new Set(), wanted: [], running: 1, values: null, at: 0, scale: 1, total: contours.size },
      });
      this._fill(record).catch((error) => {
        if (this.closed || record.model !== model) return;
        console.warn(`[viewer] the contours of ${record.sop} could not be filled`, error);
        record.problem = t("It can't be shown: {reason}", { reason: (error && error.message) || String(error) });
        record.isPartial = true;
        record.loading.running = 0;
        this._tell();
      });
      return true;
    }

    _imagesOfStudies() {
      return [...this._studies.keys()].map((uid) => this.studyStore.getEntry(uid)).filter((e) => e && e.seriesList).map((e) => e.seriesList.reduce((n, s) => n + DV.getSeriesImageInstances(s).length, 0)).join();
    }

    // The pixels inside the contours. What is drawn over an image doesn't wait for them.
    async _fill(record) {
      const { model, contours, loading } = record;
      const { rows, columns } = model.grid.planes[0];
      const fills = DVSegmentationContours.fillsOf(contours); // eslint-disable-line no-undef
      for (let from = 0; from < fills.length; from += FILL_LINES) {
        const some = fills.slice(from, from + FILL_LINES);
        const crops = await this.source.wsRequest("studies.shape", { name: "fillContours", args: [some.map(({ points, offsets }) => ({ points, offsets })), columns, rows] });
        if (this.closed || record.model !== model) return;
        crops.forEach((crop, i) => model.addFrame(some[i].slot, some[i].plane, crop));
        if (this._bytes() > MAX_BYTES) {
          record.isPartial = true;
          this.setStatus(t("{title} is too large to show whole", { title: record.title }));
          break;
        }
      }
      loading.running = 0;
      this._tell([{ segmentation: record.id, what: "properties", by: "code" }]);
    }

    _take(record, d) {
      const name = this._nameOf(record, d, d.contentDescription);
      const { model, frames, values } = M.fromDescription(d, { id: record.id, title: name });
      record.unknown = null; // of what was read before
      if (model.grid.kind === "slide") return this._takeSlide(record, d, { model, frames, values, name });
      const byPlane = new Map();
      for (const frame of frames) {
        if (!byPlane.has(frame.plane)) byPlane.set(frame.plane, []);
        byPlane.get(frame.plane).push(frame);
      }
      Object.assign(record, {
        model, title: name, state: "ready", problem: "", kind: d.type, warnings: d.warnings || [], patientId: d.patientId || "",
        // Which planes are still to be read, and what of each: {left: Map(plane -> frames), coming (asked for), wanted: [plane], running, at}
        loading: { left: byPlane, coming: new Set(), wanted: [], running: 0, values, at: 0, scale: d.type === "fractional" ? 255 / (d.maxFractionalValue || 255) : 1, max: (d.type === "fractional" && d.maxFractionalValue) || 0, top: 0, total: byPlane.size },
      });
      if (d.type === "fractional") Object.assign(model, { encoding: "fractional", fractionalType: d.fractionalType });
      this._placeAnew(record);
    }

    _takeSurfaces(record, given) {
      const { description: d } = given;
      const title = this._nameOf(record, d, d.contentDescription);
      Object.assign(record, {
        model: surfaces().fromSurfaces(given, { id: record.id, title }), title, state: "ready", problem: "", kind: "surface", warnings: d.warnings || [], patientId: d.patientId || "", loading: null,
      });
    }

    // Whether surfaces are of the space that an image lies in, and what its plane cuts of them: {record, cuts: [{segment, lines}]}, or null.
    _cutBy(record, studyUid, image) {
      const { grid, segments } = record.model;
      if (!image.geometry || !grid.frameOfReference || grid.frameOfReference !== image.frameOfReference) return null;
      if (record.studyUid !== studyUid) {
        const entry = this.studyStore.getEntry(studyUid);
        if (!record.patientId || text(entry && entry.metadata && entry.metadata.PatientID) !== record.patientId) return null;
      }
      const cuts = segments.filter((s) => s.visible && s.opacity > 0).map((segment) => ({ segment, lines: record.model.meshesOf(segment.slot).map((mesh) => surfaces().sectionOnImage(mesh, image.geometry)).filter((l) => l.length) }));
      return { record, cuts: cuts.filter((c) => c.lines.length) };
    }

    // ---- on a slide ----

    _takeShapes(record, given) {
      const { description: d } = given;
      const title = this._nameOf(record, d, d.contentDescription);
      const model = shapes().fromAnnotations(given, { id: record.id, title });
      const left = d.groups.length - model.segments.length;
      Object.assign(record, {
        model, title, state: "ready", problem: left ? tn("{n} group has shapes of an unknown type", "{n} groups have shapes of an unknown type", left) : "", kind: "ann", warnings: d.warnings || [], patientId: d.patientId || "", loading: null,
        slide: { levels: [{ model, sop: record.sop, ids: null, reader: null }], references: [...new Set(d.references.map((r) => r.sopInstanceUid).filter(Boolean))], frames: [] },
      });
    }

    _takeSlide(record, d, { model, frames, values, name }) {
      if (d.type === "fractional") Object.assign(model, { encoding: "fractional", fractionalType: d.fractionalType });
      Object.assign(record, { model, title: name, state: "ready", problem: "", kind: d.type, warnings: d.warnings || [], patientId: d.patientId || "", loading: null });
      const level = { model, sop: record.sop, ids: this._idsOf(record), reader: null };
      const scale = d.type === "fractional" ? 255 / (d.maxFractionalValue || 255) : 1;
      record.slide = { levels: [level], references: [...new Set((d.references || []).map((r) => r.sopInstanceUid).filter(Boolean))], frames };
      level.reader = new (slides().SlideReader)({
        frames, size: { rows: d.rows, columns: d.columns },
        hasRoom: () => this._makeRoom(record),
        ask: (batch) => this._askSlide(record, level, batch, { values, scale }),
        told: () => {
          if (!this.closed && record.slide && record.slide.levels.includes(level)) this._tell(level.reader.left ? [] : [{ segmentation: record.id, what: "properties", by: "code" }]);
        },
      });
      this._joinLevels(record);
    }

    async _askSlide(record, { model, ids, sop }, batch, { values, scale }) {
      try {
        const { frames } = await this.source.wsRequest("studies.segmentationFrames", { ...ids, frames: batch.map((f) => f.index), priority: "texture" });
        if (this.closed) return;
        const crops = new Map(frames.map((f) => [f.index, f.crop]));
        for (const frame of batch) {
          const crop = crops.get(frame.index);
          if (!crop) continue;
          const placed = { ...crop, x: crop.x + frame.x, y: crop.y + frame.y };
          if (frame.slot === null) model.addLabels(frame.plane, placed, values, this._unknownOf(record));
          else model.addFrame(frame.slot, frame.plane, placed, { scale });
        }
      } catch (error) {
        if (!this.closed && record.slide) {
          console.warn(`[viewer] frames of the segmentation ${sop} could not be read`, error && error.message ? error.message : error);
          this._leaveSlide(record);
          Object.assign(record, { state: "failed", model: null, problem: t("It can't be shown: {reason}", { reason: (error && error.message) || String(error) }) });
        }
        throw error;
      }
    }

    // The files of one pyramid: the same segments in one series, at other sizes.
    _joinLevels(record) {
      const nameOf = (r) => JSON.stringify([r.kind, r.model.grid.frameOfReference, r.model.segments.map((s) => [s.number, s.name])]);
      const sizeOf = (r) => r.model.grid.planes[0].columns;
      const isSameShape = (a, b) => Math.abs((a.columns / a.rows) / (b.columns / b.rows) - 1) < 0.01 && a.columns !== b.columns;
      const other = this.all().find((r) => r !== record && r.slide && !r.isOwn && r.seriesUid && r.seriesUid === record.seriesUid && r.studyUid === record.studyUid
        && nameOf(r) === nameOf(record) && r.slide.levels.every((l) => isSameShape(l.model.grid.planes[0], record.model.grid.planes[0])));
      if (!other) return;
      const [large, small] = sizeOf(other) > sizeOf(record) ? [other, record] : [record, other];
      const levels = [...large.slide.levels, ...small.slide.levels].sort((a, b) => b.model.grid.planes[0].columns - a.model.grid.planes[0].columns);
      large.slide.levels = levels;
      if (small.visible !== this.startsShown) large.visible = small.visible; // the reader's choice
      large.slide.references = [...new Set([...large.slide.references, ...small.slide.references])];
      for (const level of levels) {
        level.model.segments = large.model.segments;
        if (level.sop !== large.sop) this._joined.set(level.sop, large.id);
      }
      // The smaller one was in the list already, or is on its way into it: it is a part now.
      for (const list of this._studies.values()) if (list.includes(small)) list.splice(list.indexOf(small), 1);
    }

    _leaveSlide(record) {
      for (const level of record.slide.levels) {
        if (level.reader) level.reader.stopped = true;
        this._joined.delete(level.sop);
      }
      record.slide = null;
    }

    // -> whether there is room for more. What no view shows goes first: it is read again when one does.
    _makeRoom(record) {
      if (this._bytes() <= MAX_BYTES) return true;
      for (const r of this.all()) {
        if (!r.slide || r.isOwn || r.keepsAll) continue;
        for (const { model, reader } of r.slide.levels) {
          const box = reader && r === record && model === r.slide.at ? r.slide.box : null;
          if (!reader || !reader.read) continue;
          const { rows, columns } = reader.size;
          const isOut = (x, y, w, h) => !box || x >= box.x1 || y >= box.y1 || x + w <= box.x0 || y + h <= box.y0;
          for (const layer of model.layers) {
            for (const [plane, tiles] of [...layer.planes]) {
              const across = model.tilesAcross(plane);
              for (const index of [...tiles.keys()]) if (isOut((index % across) * M.TILE, Math.floor(index / across) * M.TILE, M.TILE, M.TILE)) model.putTile(layer, plane, index, null);
            }
          }
          // A frame of which a tile went is to be read again, all of it.
          const whole = (v) => Math.floor(v / M.TILE) * M.TILE;
          reader.forget((f) => isOut(whole(f.x), whole(f.y), M.TILE, M.TILE) || isOut(whole(f.x + columns - 1), whole(f.y + rows - 1), M.TILE, M.TILE));
          model.touch();
        }
      }
      return this._bytes() <= MAX_BYTES;
    }

    /**
     * What to draw over a slide: [{record, model, layers, plane, box, matrix, k}], the first the lowest. slide: segmentation-layer.js's slideOf(); view: the rectangle of
     * the base level that is shown; scale: pixels of the screen for one of the base level's. What isn't read yet is asked for.
     */
    onSlide(studyUid, slide, { view, scale }) {
      const S = slides();
      const out = [];
      this.records(studyUid);
      for (const record of this.all()) {
        if (!record.visible || record.state === "unshown" || record.state === "failed" || record.studyUid !== studyUid) continue;
        if (record.state === "listed") this.describe(record);
        if (record.state !== "ready" || !record.slide || !this.placeOnSlide(record, slide)) continue;
        // Another file of its series may be of a size that fits better: which there are is known first.
        const coming = this.all().filter((r) => r.seriesUid && r.seriesUid === record.seriesUid && (r.state === "listed" || r.state === "reading"));
        for (const other of coming) this.describe(other);
        if (coming.length) continue;
        const place = this.placeOnSlide(record, slide);
        if (record.model.isShapes) {
          out.push({ record, shapes: record.model, matrix: place.matrix, view });
          continue;
        }
        const { levels } = record.slide;
        const [size] = record.model.grid.planes;
        const wanted = S.levelFor(levels.map((l) => l.model.grid.planes[0]), scale / Math.hypot(place.matrix[0], place.matrix[1]));
        const at = (i) => {
          const own = levels[i].model.grid.planes[0];
          const [fx, fy] = [own.columns / size.columns, own.rows / size.rows];
          const [a, b, c, d, e, f] = place.matrix;
          const matrix = [a * fx, b * fy, c * fx, d * fy, e * fx, f * fy];
          return { matrix, box: S.boxOn(matrix, view, own), plane: Math.min(place.plane, levels[i].model.grid.planes.length - 1) };
        };
        const first = at(wanted.level);
        if (!first.box) continue;
        const { reader, model } = levels[wanted.level];
        Object.assign(record.slide, { at: model, box: first.box });
        if (reader) reader.want(first.box, first.plane);
        // Until it has come a smaller file of the pyramid stands in, if there is one.
        let [level, there] = [wanted.level, first];
        for (let i = wanted.level; i < levels.length && reader && !reader.has(first.box, first.plane); i++) {
          const next = at(i);
          if (next.box && levels[i].reader.has(next.box, next.plane)) {
            [level, there] = [i, next];
            break;
          }
        }
        const shown = levels[level];
        if (!shown.reductions) shown.reductions = new S.Reductions(shown.model);
        const k = level === wanted.level ? wanted.k : 0;
        const drawn = shown.reductions.at(k, there.plane, there.box);
        const r = 1 / 2 ** k;
        out.push({ record, plane: there.plane, k, ...drawn, matrix: there.matrix.map((v) => v * r) });
      }
      return out;
    }

    /** Where a record lies on the slide, by its largest level: {plane, matrix} or null. */
    placeOnSlide(record, slide) {
      if (!record.slide || !slide) return null;
      const places = record.slide.places || (record.slide.places = new Map()); // slide -> matrix or null
      if (!places.has(slide.key)) {
        const S = slides();
        const { grid, isShapes } = record.model;
        const isOf = S.isOf({ grid, references: record.slide.references }, slide);
        const matrix = !isOf ? null : isShapes ? shapes().matrixOn(record.model, slide, this._tileOf(record), this._matrixSizeOf(record)) : S.matrixOn(grid, slide);
        if (isOf && !matrix) record.problem = t("It doesn't say where on the slide it lies");
        else if (isOf && !isShapes && S.seemsWhole(grid, slide)) record.problem = t("By its coordinates it covers only a part of the slide, but its size fits the whole one: its place may be wrong");
        places.set(slide.key, matrix);
      }
      const matrix = places.get(slide.key);
      // One plane is for all focal planes; else each has its own.
      return matrix ? { matrix, plane: Math.min(slide.focalPlane || 0, record.model.grid.planes.length - 1) } : null;
    }

    // How large the image is that shapes were drawn on, by its own header: {columns, rows} or null.
    _matrixSizeOf(record) {
      const entry = this.studyStore.getEntry(record.studyUid);
      const m = (entry && DV.findInstanceMetadataInStudy(entry.metadata, null, record.slide.references[0])) || {};
      const [columns, rows] = [Number(m.TotalPixelMatrixColumns), Number(m.TotalPixelMatrixRows)];
      return columns > 0 && rows > 0 ? { columns, rows } : null;
    }

    // The values of a label map that it describes no segment for: what has them isn't shown, and the panel says which they are.
    _unknownOf(record) {
      return record.unknown || (record.unknown = new Set());
    }

    /** What there is to know of a file: what the library found in it, and which of its pixels aren't shown. */
    notesOf(record) {
      const { unknown, model } = record;
      const own = [];
      if (unknown && unknown.size) {
        const values = [...unknown].sort((a, b) => a - b);
        own.push(t("Pixels with values that it describes no segment for aren't shown: {values}", { values: values.slice(0, 20).join(", ") + (values.length > 20 ? "..." : "") }));
      }
      if (model && !record.isOwn && !model.isShapes && !model.isSurfaces && model.grid.kind === "planes" && M.sharedPlanes(model.grid).size) {
        own.push(t("It has several images at one place, as a 4D scan does. Its segments are shown on the images that it names, without a volume, and in MPR and 3D on those that are shown there."));
      }
      return [...own, ...(record.warnings || [])];
    }

    // Where the tile begins that shapes are counted from: only a file whose tiles are all there, in their order, says so by itself.
    _tileOf(record) {
      const { model } = record;
      if (!model.isShapes || model.frame === null) return null;
      const entry = this.studyStore.getEntry(record.studyUid);
      const m = (entry && DV.findInstanceMetadataInStudy(entry.metadata, null, record.slide.references[0])) || {};
      const [w, h, all] = [Number(m.Columns), Number(m.Rows), Number(m.TotalPixelMatrixColumns)];
      if (text(m.DimensionOrganizationType) !== "TILED_FULL" || !(w > 0 && h > 0 && all > 0)) return null;
      const across = Math.ceil(all / w);
      const down = Math.ceil(Number(m.TotalPixelMatrixRows) / h);
      const index = (model.frame - 1) % (across * down);
      return { x: (index % across) * w, y: Math.floor(index / across) * h };
    }

    /** The image of a slide that a record is of: the level that it was painted on, else one that its file names. */
    slideImageOf({ model, slide }) {
      const [source] = model.grid.isOfImages ? model.grid.planes[0].sources : [];
      return source ? source.sop : slide.references[0] || "";
    }

    /** The slide in the session's studies that a record is of: {entry, seriesIndex, series} or null. */
    _slideSeriesOf(record) {
      const { references } = record.slide;
      const { frameOfReference } = record.model.grid;
      const entry = this.studyStore.getEntry(record.studyUid);
      const list = (entry && entry.seriesList) || [];
      const frameOf = (series) => {
        const [inst] = series.slide.levels;
        return inst ? text((DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID) || {}).FrameOfReferenceUID) : "";
      };
      let seriesIndex = list.findIndex((s) => s.slide && references.some((sop) => DV.slideOwnsSop(s, sop)));
      if (seriesIndex < 0 && frameOfReference) seriesIndex = list.findIndex((s) => s.slide && frameOf(s) === frameOfReference);
      return seriesIndex < 0 ? null : { entry, seriesIndex, series: list[seriesIndex] };
    }

    // Shows a segment, or all of them, on their slide: as large as fits, and no larger than the slide's own pixels.
    async _goToOnSlide(record, segment, pane) {
      const found = this._slideSeriesOf(record);
      if (!found) return false;
      const { entry, seriesIndex, series } = found;
      const isThere = pane.studyEntry === entry && pane.selectedSeries === series && pane.slideViewport && pane.slideViewport.active;
      if (!isThere) {
        if (await this._isLeft(pane, entry, series, seriesIndex)) return MOVED_ON;
        for (let i = 0; i < 200 && !this.closed && !pane.destroyed && pane.selectedSeries === series && !(pane.slideViewport && pane.slideViewport.active); i++) await new Promise((r) => setTimeout(r, 50));
      }
      if (!isThere && isOther(pane, series)) return MOVED_ON;
      if (this.closed || pane.destroyed || !record.slide || !pane.slideViewport || !pane.slideViewport.active) return false;
      const place = this.placeOnSlide(record, DV.segmentationSlideOf(pane));
      if (!place) return false;
      const box = this._extentOnSlide(record, segment);
      if (!box) return !segment;
      const back = M.invert(place.matrix);
      const [p, q] = [M.apply(back, [box.x0, box.y0]), M.apply(back, [box.x1, box.y1])];
      const room = record.model.isShapes ? ROOM : 0;
      pane.slideViewport.showBox({ x: Math.min(p[0], q[0]) - room, y: Math.min(p[1], q[1]) - room, w: Math.abs(q[0] - p[0]) + 2 * room, h: Math.abs(q[1] - p[1]) + 2 * room });
      return true;
    }

    // Where a segment has something: by its tiles when all is read, else by the frames that the file has of it. Of a label map these don't say.
    _extentOnSlide(record, segment) {
      const { model } = record;
      if (model.isShapes) {
        const box = model.extent(segment ? segment.slot : null);
        return box && { x0: box[0], y0: box[1], x1: box[2], y1: box[3] };
      }
      const { levels: [{ reader }], frames } = record.slide;
      const boxes = [];
      if (reader && !reader.isAll) {
        const { rows, columns } = reader.size;
        for (const f of frames) if (f.slot !== null && (!segment || f.slot === segment.slot)) boxes.push([f.x, f.y, f.x + columns, f.y + rows]);
      }
      if (!boxes.length) {
        for (const layer of model.layers) {
          for (const [plane, tiles] of layer.planes) {
            const across = model.tilesAcross(plane);
            for (const [index, tile] of tiles) {
              if (segment && !model._countsOf(layer, plane, index, tile).get(segment.slot)) continue;
              const [x, y] = [(index % across) * M.TILE, Math.floor(index / across) * M.TILE];
              boxes.push([x, y, x + M.TILE, y + M.TILE]);
            }
          }
        }
      }
      if (!boxes.length) return null;
      const [size] = model.grid.planes;
      const least = (i) => boxes.reduce((m, b) => Math.min(m, b[i]), Infinity);
      const most = (i) => boxes.reduce((m, b) => Math.max(m, b[i]), 0);
      return { x0: least(0), y0: least(1), x1: Math.min(size.columns, most(2)), y1: Math.min(size.rows, most(3)) };
    }

    /** How far the reading of a slide's segmentation is: {left, isShort}: frames on their way, and whether a view has more than can be read. */
    progressOf(record) {
      const readers = record.slide ? record.slide.levels.map((l) => l.reader).filter(Boolean) : [];
      return { left: readers.reduce((n, r) => n + r.left, 0), isShort: readers.some((r) => r.isShort) };
    }

    /** The sizes of its segments are wanted: a file that isn't too long is read whole for them. */
    wantSizes(record) {
      if (!record.slide) return this.want(record, record.loading.at);
      const [{ reader }] = record.slide.levels;
      if (reader && reader.frames.length <= MAX_WHOLE_FRAMES && !reader.all && !reader.isShort) reader.wantAll();
    }

    /** Whether all of it is read. */
    isWhole(record) {
      if (record.slide) return record.state === "ready" && (!record.slide.levels[0].reader || record.slide.levels[0].reader.isAll);
      return record.state === "ready" && (!record.loading || (!record.loading.left.size && !record.loading.running));
    }

    /** Asks for the pixels of a plane, before the others. */
    want(record, plane) {
      const { loading } = record;
      if (!loading || (!loading.left.size && !loading.running)) return;
      loading.at = plane;
      if (loading.left.has(plane) && !loading.wanted.includes(plane)) loading.wanted.push(plane);
      this._load(record);
    }

    /** Resolves with the record once every plane is read (or it can't be). */
    async whole(record) {
      await this.describe(record);
      while (!this.closed && record.state === "ready" && !this.isWhole(record) && !record.isPartial) {
        if (record.slide) {
          const [{ reader }] = record.slide.levels;
          record.keepsAll = true;
          if (reader.isShort) break;
          reader.wantAll();
        } else this.want(record, record.loading.at);
        await this._change();
      }
      return record;
    }

    bytes() {
      return this._bytes();
    }

    _bytes() {
      return this.all().reduce((n, r) => n + (r.slide ? r.slide.levels.reduce((m, l) => m + l.model.bytes, 0) : r.model ? r.model.bytes : 0), 0);
    }

    // The next frames: of the planes that are shown, then of those nearest to the last of them.
    _nextBatch(loading) {
      const batch = [];
      const isWanted = loading.wanted.length > 0;
      while (batch.length < BATCH_FRAMES && loading.left.size) {
        let plane = loading.wanted.shift();
        if (plane === undefined) {
          if (isWanted && batch.length) break;
          for (const p of loading.left.keys()) if (plane === undefined || Math.abs(p - loading.at) < Math.abs(plane - loading.at)) plane = p;
        }
        const frames = loading.left.get(plane);
        if (!frames) continue;
        loading.left.delete(plane);
        batch.push(...frames);
      }
      return { batch, isWanted };
    }

    _load(record) {
      const { loading, model } = record;
      while (loading.running < BATCHES && loading.left.size) {
        if (this._bytes() > MAX_BYTES) {
          if (!record.isPartial) {
            record.isPartial = true;
            this.setStatus(t("{title} is too large to show whole", { title: record.title }));
            this._tell();
          }
          return;
        }
        const { batch, isWanted } = this._nextBatch(loading);
        if (!batch.length) return;
        loading.running += 1;
        const planes = [...new Set(batch.map((f) => f.plane))];
        for (const plane of planes) loading.coming.add(plane);
        const ids = this._idsOf(record);
        this.source
          .wsRequest("studies.segmentationFrames", { ...ids, frames: batch.map((f) => f.index), priority: isWanted ? "texture" : "background" })
          .then(({ frames }) => {
            if (this.closed || record.model !== model) return;
            const crops = new Map(frames.map((f) => [f.index, f.crop]));
            for (const frame of batch) {
              const crop = crops.get(frame.index);
              if (!crop) continue;
              const placed = frame.x || frame.y ? { ...crop, x: crop.x + frame.x, y: crop.y + frame.y } : crop;
              if (loading.max) loading.top = crop.data.reduce((most, value) => Math.max(most, value), loading.top);
              if (frame.slot === null) model.addLabels(frame.plane, placed, loading.values, this._unknownOf(record));
              else model.addFrame(frame.slot, frame.plane, placed, { scale: loading.scale });
            }
          })
          .catch((error) => {
            if (this.closed || record.model !== model) return;
            console.warn(`[viewer] frames of the segmentation ${record.sop} could not be read`, error && error.message ? error.message : error);
            // Part of it would pass for all of it.
            Object.assign(record, { state: "failed", model: null, problem: t("It can't be shown: {reason}", { reason: (error && error.message) || String(error) }) });
          })
          .finally(() => {
            if (this.closed) return;
            loading.running -= 1;
            for (const plane of planes) loading.coming.delete(plane);
            if (record.model === model) this._load(record);
            const isDone = !loading.left.size && !loading.running;
            // A mask of 0 and 1 in a file that counts to 255: as probabilities all of it is next to nothing.
            if (isDone && record.model === model && loading.top === 1 && loading.max > 1) {
              model.fillFractions();
              record.problem = t("Its only values are 0 and 1 of {max}: 1 is taken for the whole pixel", { max: loading.max });
            }
            this._tell(isDone && record.model === model ? [{ segmentation: record.id, what: "properties", by: "code" }] : []);
          });
      }
    }

    // ---- what to draw ----

    /** The Patient ID that an object of a study says, when it is another than the study's: {patient, study}, else null. */
    otherPatientOf(record) {
      const entry = this.studyStore.getEntry(record.studyUid);
      const study = text(entry && entry.metadata && entry.metadata.PatientID);
      return record.patientId && study && record.patientId !== study ? { patient: record.patientId, study } : null;
    }

    /** Whether the segmentation is for a study: its own, or another of the same patient whose images it names. */
    _isFor(record, studyUid, sop) {
      if (record.studyUid === studyUid) return true;
      if (!record.model || !record.patientId) return false;
      const entry = this.studyStore.getEntry(studyUid);
      const patient = text(entry && entry.metadata && entry.metadata.PatientID);
      return patient === record.patientId && record.model.grid.planes.some((p) => p.sources.some((s) => s.sop === sop));
    }

    /** The plane of a record that is of `image`: {plane, matrix} or null. Remembered: a pane asks for every picture that it draws. */
    placeOn(record, image) {
      const { model } = record;
      if (!model || model.isSurfaces) return null;
      if (record.placesOf !== model) Object.assign(record, { placesOf: model, places: new Map() });
      const key = `${image.sop}/${image.frame}/${image.geometry ? image.geometry.position.join() : ""}`;
      if (!record.places.has(key)) record.places.set(key, M.planeFor(model.grid, image, this._seriesOf(image)));
      return record.places.get(key);
    }

    // What planeFor asks of the series that an image is of, for a plane that doesn't name it. Looked up when it does.
    _seriesOf(image) {
      let of;
      const series = () => (of === undefined ? (of = this._framesWith(image.sop)) : of);
      const own = `${image.sop}/${image.frame}`;
      return {
        seriesStep: () => (series() ? series().stepMm : 0),
        isOfAnother: (plane, away) => plane.sources.some(({ sop, frame }) => {
          const name = `${sop}/${frame}`;
          const other = name !== own && series() ? series().frames.get(name) : null;
          const place = other && other.geometry && M.toGrid(other.geometry, plane.geometry);
          return !!place && place.away <= away + SAME_MM;
        }),
      };
    }

    // Images have come or gone: where the planes of a file lie on them is looked up again.
    _placeAnew(record) {
      if (!record.model || record.isOwn || record.slide || record.structures || record.model.grid.kind !== "planes") return;
      record.places = new Map();
      record.model.grid.imagePlaces = this.placesOfSource(record);
    }

    shownFor(studyUid, image) {
      const out = [];
      this.records(studyUid);
      for (const record of this.all()) {
        if (!record.visible || record.state === "unshown" || record.state === "failed") continue;
        if (record.state === "listed" && record.studyUid === studyUid) this.describe(record);
        if (record.state === "ready" && record.model.isSurfaces) {
          const cut = this._cutBy(record, studyUid, image);
          if (cut && cut.cuts.length) out.push(cut);
          continue;
        }
        if (record.state !== "ready" || record.slide || !this._isFor(record, studyUid, image.sop)) continue;
        const place = this.placeOn(record, image);
        if (!place) continue;
        this.want(record, place.plane);
        out.push({ record, ...place });
      }
      return out;
    }

    /** Resolves once what shownFor gives for the image is read, or can't be. */
    async readyFor(studyUid, image) {
      await Promise.all(this.records(studyUid).filter((r) => r.visible && (r.state === "listed" || r.state === "reading")).map((r) => this.describe(r)));
      const isWaiting = () => this.shownFor(studyUid, image).some(({ record, plane, cuts }) => !cuts && !record.isPartial && record.loading && (record.loading.left.has(plane) || record.loading.coming.has(plane)));
      while (!this.closed && isWaiting()) await this._change();
    }

    // The next time anything is told.
    _change() {
      if (this.closed) return Promise.resolve();
      return new Promise((resolve) => {
        const off = this.on(() => {
          off();
          this._waiting.delete(resolve);
          resolve();
        });
        this._waiting.add(resolve);
      });
    }

    /** Whether any segmentation of the study is of the image, shown or not. */
    isOnImage(record, studyUid, image) {
      return record.state === "ready" && this._isFor(record, studyUid, image.sop) && !!this.placeOn(record, image);
    }

    /**
     * Whether it has something to show at an image, whether it is on or not. Of one whose header isn't read yet, or that can't be shown, what the study's metadata
     * says it is of (`named`: the images). A header that isn't read is asked for.
     */
    isOf(record, studyUid, image, named) {
      if (record.state === "listed" && record.studyUid === studyUid) this.describe(record);
      if (record.state !== "ready") return named.has(image.sop);
      if (record.slide) return record.slide.references.includes(image.sop);
      if (!record.model.isSurfaces) return this.isOnImage(record, studyUid, image);
      const cut = this._cutBy(record, studyUid, image);
      return !!cut && cut.cuts.length > 0;
    }

    // ---- the reader's and the host's ----

    setVisible(ref, visible, by = "code") {
      const found = this.find(ref);
      if (!found) return false;
      const of = found.segment || found.record;
      if (of.visible === !!visible) return true;
      of.visible = !!visible;
      this._tell([{ segmentation: found.record.id, ...(found.segment ? { segment: found.segment.uid } : {}), what: "visible", by }]);
      return true;
    }

    /** change: {opacity, color, name, locked...} of a segment. */
    setSegment(ref, change, by = "code") {
      const found = this.find(ref);
      if (!found || !found.segment) return false;
      Object.assign(found.segment, change);
      if (Object.keys(change).some((key) => key !== "opacity")) found.record.model.touch(); // an opacity isn't saved
      this._tell([{ segmentation: found.record.id, segment: found.segment.uid, what: "properties", by }]);
      return true;
    }

    // keep: false for a while only, as a step of a reading protocol has it: it isn't remembered.
    setStyle(change, { keep = true } = {}) {
      const next = { ...this.style, ...change };
      if (!MODES.includes(next.mode)) next.mode = DEFAULT_STYLE.mode;
      next.width = Math.max(1, Math.min(6, Number(next.width) || DEFAULT_STYLE.width));
      next.opacity = Math.max(0, Math.min(1, Number.isFinite(Number(next.opacity)) ? Number(next.opacity) : DEFAULT_STYLE.opacity));
      this.style = next;
      try {
        if (keep && this.storage) this.storage().setItem(STYLE_KEY, JSON.stringify(next));
      } catch {
        // a private window: it isn't remembered
      }
      this._tell();
    }

    /** The host's preferences came, or the reader's settings were taken from a file. */
    settingsChanged() {
      const next = { ...DEFAULT_STYLE, ...this._readStyle() };
      if (["mode", "width", "opacity"].every((name) => next[name] === this.style[name])) return;
      this.style = next;
      this._tell();
    }

    _readStyle() {
      try {
        const kept = this.storage && JSON.parse(this.storage().getItem(STYLE_KEY) || "null");
        if (!kept || typeof kept !== "object") return {};
        const { mode, width, opacity } = kept;
        return { ...(MODES.includes(mode) ? { mode } : {}), ...(width >= 1 && width <= 6 ? { width } : {}), ...(opacity >= 0 && opacity <= 1 ? { opacity } : {}) };
      } catch {
        return {};
      }
    }

    /** The label of the host's list that a segment of a file has by its coded type and name; null: none. */
    labelFor(segment) {
      const { labels } = (DV.viewerConfig && DV.viewerConfig.segmentation && DV.viewerConfig.segmentation()) || {};
      const type = segment.type || {};
      const label = (labels || []).find((l) => l.name === segment.name && (!l.type || (l.type.value === type.value && l.type.scheme === type.scheme)));
      return label ? { ...label } : null;
    }

    /** What an extension and the host read (docs/viewer-host-contract.md, "Segmentations"). */
    list(studyUid) {
      const records = studyUid ? this.records(studyUid) : this.all();
      return records.filter((r) => r.state === "ready").map((record) => {
        const { model } = record;
        const { study, series } = model.on || {};
        const sop = record.slide ? this.slideImageOf(record) : (model.on || {}).sop;
        const [size] = model.grid.planes;
        return {
          id: record.id, title: record.title, readOnly: !!model.readOnly, saved: !record.isOwn || (record.savedVersion === model.version && !model.readOnly),
          on: { study: study || record.studyUid, series: series || "", ...(sop ? { sop } : {}) },
          ...(record.slide && !model.isShapes ? { level: { totalRows: size.rows, totalColumns: size.columns } } : {}),
          extension: model.extension || null,
          visible: record.visible,
          segments: model.segments.map((s) => {
            const measured = this.isWhole(record) ? model.measure(s.slot) : null;
            return {
              uid: s.uid, label: s.label ? { ...s.label } : this.labelFor(s), name: s.name, color: M.rgbToHex(s.color), visible: s.visible, locked: s.locked,
              source: { ...s.source }, edited: s.edited, frames: measured ? measured.planes : 0,
              volumeMl: measured ? measured.volumeMl : null, areaMm2: measured ? measured.areaMm2 : null,
              ...(model.isShapes ? { shape: s.shape, shapes: measured ? measured.shapes : 0 } : {}),
            };
          }),
        };
      });
    }

    // ---- showing one ----

    /** Where the middle of a segment, or of the segmentation, is: the plane, once enough is read to know it. */
    async _middleOf(record, segment) {
      const { model, loading } = record;
      if (record.contours) await this.whole(record);
      if (this.isWhole(record)) {
        const slots = segment ? [segment.slot] : model.segments.map((s) => s.slot);
        const best = slots.map((slot) => model.measure(slot)).sort((a, b) => b.pixels - a.pixels)[0];
        if (best && best.middle != null) return best.middle;
        const lines = this.linePlanes(record, segment);
        return lines.length ? lines[lines.length >> 1] : segment ? null : 0;
      }
      // Not all of it is read: the middle one of the planes that have a frame of it. A label map's frames don't say, so it is read first.
      const planes = [];
      if (record.kind === "labelmap" && segment) {
        await this.whole(record);
        return this.isWhole(record) ? this._middleOf(record, segment) : null;
      }
      for (const [plane, frames] of loading.left) if (!segment || frames.some((f) => f.slot === segment.slot)) planes.push(plane);
      for (const layer of model.layers) for (const plane of layer.planes.keys()) if (!segment || model.pixelsByPlane(segment.slot).has(plane)) planes.push(plane);
      planes.sort((a, b) => a - b);
      return planes.length ? planes[planes.length >> 1] : null;
    }

    /** The planes on which a structure set has anything of a region, also what has no inside: a point, an open line. */
    linePlanes(record, segment = null) {
      const planes = [...(record.contours || [])].filter(([, lines]) => !segment || lines.some((line) => line.slot === segment.slot)).map(([plane]) => plane);
      return planes.sort((a, b) => a - b);
    }

    /** An image of the session's studies that the plane is of: {entry, seriesIndex, series, instance, frame} or null. */
    imageOfPlane(record, plane) {
      const entries = [record.studyUid, ...this._studies.keys()].filter((uid, i, all) => all.indexOf(uid) === i).map((uid) => this.studyStore.getEntry(uid)).filter((e) => e && e.seriesList);
      const named = record.model.grid.planes[plane].sources;
      const search = (test) => {
        for (const entry of entries) {
          for (let seriesIndex = 0; seriesIndex < entry.seriesList.length; seriesIndex++) {
            const series = entry.seriesList[seriesIndex];
            for (const instance of DV.getSeriesImageInstances(series)) {
              const frame = test(entry, instance);
              if (frame >= 0) return { entry, seriesIndex, series, instance, frame };
            }
          }
        }
        return null;
      };
      const byName = (isSure) => search((entry, inst) => {
        const source = named.find((s) => s.sop === inst.sopInstanceUID);
        if (!source || !isSure) return source ? source.frame : -1;
        const image = imageOf(source.sop, source.frame, DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID));
        const place = image.geometry && this.placeOn(record, image);
        return !image.geometry || (place && place.plane === plane) ? source.frame : -1;
      });
      if (record.model.grid.kind !== "planes") return byName(false);
      // A file can name one image and say that the frame lies where another is: it is drawn where it lies.
      return byName(true) || search((entry, inst) => {
        if (entry.studyInstanceUID !== record.studyUid) return -1;
        const metadata = DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID);
        for (let frame = 0; frame < DV.getFrameCountForInstance(inst); frame++) {
          const place = this.placeOn(record, imageOf(inst.sopInstanceUID, frame, metadata));
          if (place && place.plane === plane) return frame;
          if (!place && frame === 0 && !imageOf(inst.sopInstanceUID, 0, metadata).geometry) return -1;
        }
        return -1;
      }) || byName(false);
    }

    /**
     * The frames of a series as planeFor takes images: {frames: Map("sop/frame" -> image), stepMm: how far apart the nearest two are, left: Set of those that
     * the series' volume leaves out, as an image before them has their place}.
     */
    _framesOf(entry, series) {
      const instances = DV.getSeriesImageInstances(series);
      const kept = this._series.get(series);
      if (kept && kept.count === instances.length && kept.metadata === entry.metadata) return kept;
      const frames = new Map();
      for (const inst of instances) {
        const metadata = DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID);
        for (let frame = 0; frame < DV.getFrameCountForInstance(inst); frame++) frames.set(`${inst.sopInstanceUID}/${frame}`, imageOf(inst.sopInstanceUID, frame, metadata));
      }
      const placed = [...frames.values()].filter((image) => image.geometry);
      const grid = { planes: placed.map((image) => ({ geometry: image.geometry })) };
      const taken = new Set();
      const left = new Set();
      const groups = M.sharedPlanes(grid);
      placed.forEach(({ sop, frame }, i) => {
        const group = groups.get(i);
        if (group === undefined) return;
        if (taken.has(group)) left.add(`${sop}/${frame}`);
        taken.add(group);
      });
      const found = { count: instances.length, metadata: entry.metadata, frames, stepMm: M.stepOf(grid.planes) || 0, left };
      this._series.set(series, found);
      return found;
    }

    // The series of the session's studies that has an image: what _framesOf says of it, or null.
    _framesWith(sop) {
      for (const uid of this._studies.keys()) {
        const entry = this.studyStore.getEntry(uid);
        const series = ((entry && entry.seriesList) || []).find((s) => !s.slide && DV.getSeriesImageInstances(s).some((i) => i.sopInstanceUID === sop));
        if (series) return this._framesOf(entry, series);
      }
      return null;
    }

    // The images of a series (_framesOf's) that its volume doesn't have: of those at one place it has the first, or the ones in `shown`, [{sop, frame}] of
    // one time point (time-browse.js volumeSlices).
    _leftOf(of, shown) {
      if (!shown) return of.left;
      if (!of.leftBy) of.leftBy = new WeakMap();
      if (!of.leftBy.has(shown)) {
        const has = new Set(shown.map(({ sop, frame }) => `${sop}/${frame}`));
        of.leftBy.set(shown, new Set([...of.frames.keys()].filter((name) => !has.has(name))));
      }
      return of.leftBy.get(shown);
    }

    /**
     * The planes of a record that the volume of a series doesn't have (_leftOf). A Set of planes, or null: none. What it
     * can't tell, planes at one place of which none names an image of the series, isn't there either.
     */
    outsideVolume(record, entry, series, shown = null) {
      const { grid } = record.model;
      const of = this._framesOf(entry, series);
      const { frames } = of;
      const left = this._leftOf(of, shown);
      const shared = M.sharedPlanes(grid);
      if (!left.size && !shared.size) return null;
      const kept = record.outside;
      if (kept && kept.grid === grid && kept.left === left && kept.planes === grid.planes.length) return kept.set;
      const set = new Set();
      grid.planes.forEach(({ sources }, plane) => {
        const own = sources.map((s) => `${s.sop}/${s.frame}`).filter((name) => frames.has(name));
        if (own.length ? own.every((name) => left.has(name)) : shared.has(plane)) set.add(plane);
      });
      record.outside = { grid, left, planes: grid.planes.length, set: set.size ? set : null };
      return record.outside.set;
    }

    /** Where the images are that its planes are of, as [x, y, z] of each: also those that it has nothing on. */
    placesOfSource(record) {
      const { grid } = record.model;
      const named = new Set(grid.planes.flatMap((p) => p.sources.map((s) => s.sop)));
      const entry = this.studyStore.getEntry(record.studyUid);
      const series = ((entry && entry.seriesList) || []).find((s) => DV.getSeriesImageInstances(s).some((i) => named.has(i.sopInstanceUID)));
      if (!series) return [];
      const of = this._framesOf(entry, series);
      if (record.sourcePlaces && record.sourcePlaces.of === of) return record.sourcePlaces.places;
      const first = grid.planes.find((p) => p.geometry);
      const places = [...of.frames.values()].map((image) => image.geometry).filter((g) => g && (!first || M.toGrid(g, first.geometry))).map((g) => g.position);
      record.sourcePlaces = { of, places };
      return places;
    }

    /** The same of its grid, before any of its pixels are read. */
    *imagesOfGrid(record) {
      const n = record.model.grid.planes.length;
      for (const plane of [n >> 1, 0, n - 1]) {
        const image = this.imageOfPlane(record, plane);
        if (image) yield image;
      }
    }

    /** Images of the session's studies that it is of, from its middle outwards. */
    *imagesOf(record) {
      const filled = [...new Set(record.model.layers.flatMap((layer) => [...layer.planes.keys()]))].sort((a, b) => a - b);
      const used = filled.length ? filled : this.linePlanes(record);
      if (!used.length) yield* this.imagesOfGrid(record); // there is nothing in it
      const middle = used.length >> 1;
      for (let i = 0; i < used.length; i++) {
        const plane = used[middle + (i % 2 ? (i + 1) >> 1 : -(i >> 1))];
        const image = plane === undefined ? null : this.imageOfPlane(record, plane);
        if (image) yield image;
      }
    }

    /** Shows the middle of a segment (or of the segmentation) in the active pane, or in `controller`. -> whether it is shown */
    async goTo(ref, { controller = null, by = "code" } = {}) {
      const record = ref && this.record(ref.segmentation);
      if (!record || !this.grid) return false;
      await this.describe(record);
      const found = this.find(ref);
      if (this.closed || !found || record.state !== "ready") return false;
      if (record.slide) {
        const pane = controller && !controller.destroyed ? controller : this.grid.activeController;
        const isShown = !!pane && (await this._goToOnSlide(record, found.segment, pane));
        if (!isShown || isShown === MOVED_ON) return isShown;
        this.setVisible({ segmentation: record.id }, true, by);
        if (found.segment) this.setVisible(ref, true, by);
        return true;
      }
      if (record.model.isSurfaces) {
        const pane = controller && !controller.destroyed ? controller : this.grid.activeController;
        const middle = record.model.middleOf(0, found.segment ? found.segment.slot : null);
        if (!pane || !middle) return false;
        const isInVolume = !!DV.showSegmentInVolume && DV.showSegmentInVolume(pane, record, 0, found.segment ? found.segment.slot : null);
        const image = isInVolume ? null : this._imageAt(record, middle, pane);
        if (!isInVolume && !image) return false;
        this.setVisible({ segmentation: record.id }, true, by);
        if (found.segment) this.setVisible(ref, true, by);
        return isInVolume || this._showImage(pane, image);
      }
      const plane = await this._middleOf(record, found.segment);
      if (plane == null || this.closed || record.state !== "ready") return false;
      const image = this.imageOfPlane(record, plane);
      const pane = controller && !controller.destroyed ? controller : this.grid.activeController;
      if (!pane) return false;
      const isInVolume = !!DV.showSegmentInVolume && DV.showSegmentInVolume(pane, record, plane, found.segment ? found.segment.slot : null);
      if (!image && !isInVolume) return false;
      if (!record.visible) this.setVisible({ segmentation: record.id }, true, by);
      if (found.segment && !found.segment.visible) this.setVisible(ref, true, by);
      if (isInVolume) return true;
      return this._showImage(pane, image);
    }

    // The image nearest to a place in the patient, of the frame of reference of surfaces: of the pane's own series if that is one, else of one that they name.
    _imageAt({ studyUid, model: { grid } }, point, pane) {
      const entry = this.studyStore.getEntry(studyUid);
      const named = new Set(grid.planes.flatMap((p) => p.sources.map((s) => s.sop)));
      let best = null;
      ((entry && entry.seriesList) || []).forEach((series, seriesIndex) => {
        if (series.slide) return;
        const instances = DV.getSeriesImageInstances(series);
        const rank = series === pane.selectedSeries ? 2 : instances.some((i) => named.has(i.sopInstanceUID)) ? 1 : 0;
        if (best && best.rank > rank) return;
        for (const instance of instances) {
          const metadata = DV.findInstanceMetadataInStudy(entry.metadata, instance.seriesInstanceUID, instance.sopInstanceUID);
          for (let frame = 0; frame < DV.getFrameCountForInstance(instance); frame++) {
            const { geometry: g, frameOfReference } = imageOf(instance.sopInstanceUID, frame, metadata);
            if (!g || !grid.frameOfReference || frameOfReference !== grid.frameOfReference) break;
            const normal = [g.row[1] * g.column[2] - g.row[2] * g.column[1], g.row[2] * g.column[0] - g.row[0] * g.column[2], g.row[0] * g.column[1] - g.row[1] * g.column[0]];
            const away = Math.abs(normal.reduce((sum, n, k) => sum + n * (point[k] - g.position[k]), 0));
            if (!best || rank > best.rank || away < best.away) best = { entry, seriesIndex, series, instance, frame, rank, away };
          }
        }
      });
      return best;
    }

    async _showImage(pane, { entry, seriesIndex, series, instance, frame }) {
      const studyUid = entry.studyInstanceUID;
      const isThere = pane.studyEntry && pane.studyEntry.studyInstanceUID === studyUid && pane.selectedSeries === series;
      if (!isThere && (await this._isLeft(pane, entry, series, seriesIndex))) return MOVED_ON;
      if (this.closed || pane.destroyed) return false;
      if (series.slide) return true;
      const now = pane.getViewState && isThere ? pane.getViewState({}) : null;
      const ref = DVViewState.buildReference({
        studyUid, seriesUid: series.seriesInstanceUID, sopUid: instance.sopInstanceUID, sopClass: instance.sopClassUID,
        frameIndex: frame, frameCount: DV.getFrameCountForInstance(instance), seriesNumber: series.seriesNumber, instanceNumber: instance.InstanceNumber,
        view: now && !now.mpr ? now : undefined,
      });
      return !!(await pane.applyViewState(ref, { byReader: true })) || (isOther(pane, series) && MOVED_ON);
    }

    // Shows a series in a pane -> whether the reader has chosen something else for the pane before it was there.
    async _isLeft(pane, entry, series, seriesIndex) {
      const loading = this.grid.activateSeriesInPane(this.grid.controllers.indexOf(pane), entry.studyInstanceUID, seriesIndex);
      const attempt = pane._readerAttempt; // the one that this load has claimed
      await loading;
      return !pane.destroyed && pane._readerAttempt !== attempt && isOther(pane, series);
    }

    /**
     * The reader chose a series that is a segmentation: it is shown on its images, in the pane. false: the series isn't one, or there is nothing
     * to show it on, which the pane then says of the series.
     */
    async openSeries(controller, entry, seriesIndex) {
      const series = entry.seriesList[seriesIndex];
      if (!series || !series.representative || series.representative.kind !== this.kind) return false;
      const own = this.records(entry.studyInstanceUID).filter((r) => (series.instances || []).some((inst) => inst.sopInstanceUID === r.sop));
      const attempt = controller._readerAttempt;
      for (const record of own) {
        await this.describe(record);
        if (this.closed || controller.destroyed || controller._readerAttempt !== attempt) return true; // the reader went on to something else
        if (record.state !== "ready") continue;
        const isShown = await this.goTo({ segmentation: record.id }, { controller, by: "reader" });
        if (isShown === MOVED_ON) return true;
        if (isShown) {
          this.setStatus(t("{title} is shown on its images", { title: record.title }));
          return true;
        }
        if (record.state === "ready") record.problem = t("The images it belongs to are not in this study");
      }
      this._tell();
      return false;
    }

    /** Why a segmentation series shows nothing, for the pane; "" for another series. */
    reasonOf(series) {
      if (!series || !series.representative || series.representative.kind !== this.kind) return "";
      const own = this.all().filter((r) => (series.instances || []).some((inst) => inst.sopInstanceUID === r.sop));
      return own.map((r) => r.problem).find(Boolean) || t("The images it belongs to are not in this study");
    }
  }

  /** The kind of object that a record is saved as (StoredObjectKind). `isEmpty`: nothing is left of it, which no file of shapes or surfaces can say. */
  const kindOf = (record, isEmpty = false) => {
    const { encoding } = record.model || {};
    return encoding === "rtstruct" || (["ann", "surface"].includes(encoding) && !isEmpty) ? encoding : "seg";
  };

  Object.assign(DV, { segmentationKindOf: kindOf, SEGMENTATION_MAX_BYTES: MAX_BYTES, SEGMENTATION_MOVED_ON: MOVED_ON, SegmentationStore, segmentationImageOf: imageOf, segmentationDate: dateOf, SEGMENTATION_STYLE: DEFAULT_STYLE });
  if (DV.studyViews) {
    DV.studyViews.register({
      name: "the segmentations",
      shows: ["#segments-list", ".viewer-seg-canvas", ".viewer-shape-tip"],
      replaced: ({ sops }) => DV.segmentations && DV.segmentations.replaced(sops),
      reread: ({ studyUid }) => DV.segmentations && DV.segmentations.refresh(studyUid),
    });
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { SegmentationStore, imageOf, DEFAULT_STYLE, MAX_BYTES };
})((globalThis.DV = globalThis.DV || {}));
