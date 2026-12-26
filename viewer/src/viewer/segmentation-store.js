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
  const OUR_SERIES = ["Segmentations", "Structure Sets"]; // src/core/objects/common.js SERIES.seg, SERIES.rtstruct
  const BATCH_FRAMES = 24; // frames asked for at once
  const BATCHES = 2; // requests of one file on their way

  const FILL_LINES = 64; // regions on an image whose inside is asked for at once

  const SEG_CLASSES = new Set(["1.2.840.10008.5.1.4.1.1.66.4", "1.2.840.10008.5.1.4.1.1.66.7"]);
  const STRUCTURES = "1.2.840.10008.5.1.4.1.1.481.3"; // RT Structure Set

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
      this._changes = [];
      this._telling = false;
      this.closed = false;
      this.mine = new Map(); // setMine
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
      if (this.baseOf(record)) this.refresh(record.studyUid);
    }

    /** `isDeleted`: the reader deleted it, and with it what is in the study of it. */
    removeOwn(record, { isDeleted = false } = {}) {
      const list = this._listOf(record.studyUid);
      if (list.includes(record)) list.splice(list.indexOf(record), 1);
      if (isDeleted && this.baseOf(record)) this.deleted.add(record);
      if (this.baseOf(record)) this.refresh(record.studyUid);
    }

    /** The object that the next save of a record replaces: what it was saved as last, or was made from. "" none. */
    baseOf(record) {
      return record.savedAs || record.from || "";
    }

    hasPixels(record) {
      const { model } = record;
      if (!record.pixels || record.pixels.version !== model.version) {
        const isFull = (tile) => (typeof tile.v === "number" ? tile.v > 0 : tile.v.some((v) => v > 0));
        const any = model.layers.some((layer) => [...layer.planes.values()].some((tiles) => [...tiles.values()].some(isFull)));
        record.pixels = { version: model.version, any };
      }
      return record.pixels.any;
    }

    /** Whether what is here of the reader's own is another than what was saved: also that nothing is left of it. */
    needsSave(record) {
      if (!record.isOwn || !record.model || record.model.readOnly) return false;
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
          const isPlain = DV.plainSegmentations && DV.plainSegmentations.has(inst.sopInstanceUID);
          if (inst.kind !== "segmentation" && !isPlain) continue;
          const id = inst.sopInstanceUID;
          if (replaced.has(id)) continue;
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
      let now = null;
      for (const record of this.all()) {
        if (!record.structures || record.isOwn) continue;
        now = now === null ? this._imagesOfStudies() : now;
        if (record.imagesSeen !== now && !this._takeStructures(record, record.structures) && !record.model) record.state = "failed";
      }
    }

    _newRecord(studyUid, series, inst) {
      const isStructures = inst.sopClassUID === STRUCTURES;
      const isSeg = SEG_CLASSES.has(inst.sopClassUID) || isStructures;
      const state = isSeg && this.canRead ? "listed" : "unshown";
      return {
        id: inst.sopInstanceUID, studyUid, seriesUid: series.seriesInstanceUID, sop: inst.sopInstanceUID, sopClass: inst.sopClassUID,
        seriesNumber: series.seriesNumber, title: series.seriesDescription || "", state, visible: true, model: null, isOwn: false,
        problem: state === "listed" ? "" : isSeg ? t("This source can't show segmentations") : t("This kind of segmentation can't be shown yet"),
        loading: null, isStructures, seriesTitle: series.seriesDescription || "",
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

    find(ref) {
      const record = ref && this.record(ref.segmentation);
      const segment = record && record.model && ref.segment ? record.model.segment(ref.segment) : null;
      return record && (segment || !ref.segment) ? { record, segment } : null;
    }

    /** Objects have other content, or are gone: what was read of them isn't theirs any more. */
    replaced(sops) {
      let any = false;
      for (const record of this.all()) {
        if (record.isOwn || !sops.has(record.sop) || record.state === "unshown") continue;
        Object.assign(record, { model: null, state: "listed", problem: "", loading: null, contours: null, structures: null });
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
      Object.assign(record, { id, sop: null, isOwn: true, isGiven: true, given: { id, readable: { kind: "file", file: blob } }, savedVersion: null });
      if (record.state !== "listed") throw coded("DV_SEG_ENCODING", record.problem);
      let d;
      const structures = await this.source.wsRequest("studies.structureSet", this._idsOf(record)).catch(() => null); // refused for any other object
      try {
        d = structures ? structures.description : await this.source.wsRequest("studies.segmentation", this._idsOf(record));
        if (!structures && !d.layout) throw new Error(d.problem || "it doesn't say where its frames are");
      } catch (error) {
        throw coded("DV_SEG_ENCODING", `it can't be read: ${(error && error.message) || error}`);
      }
      const entry = this.studyStore.getEntry(studyUid);
      const patient = text(entry && entry.metadata && entry.metadata.PatientID);
      if (d.patientId && patient && d.patientId !== patient) throw coded("DV_SEG_GRID", "it is of another patient");
      if (!structures) this._take(record, d);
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
        .wsRequest(record.isStructures ? "studies.structureSet" : "studies.segmentation", ids)
        .then((d) => {
          if (this.closed || record.describing !== mine) return record;
          if (record.isStructures) {
            if (!this._takeStructures(record, d)) Object.assign(record, { state: "failed", problem: t("The images it belongs to are not in this study") });
            this._tell(record.state === "ready" ? [{ segmentation: record.id, what: "added", by: "code" }] : []);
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

    // The images that a structure set was drawn on: {grid, on, count} or null. The series that it names most, else one in its frame of reference.
    _gridOfStructures(record, { description: d, points, offsets }) {
      const entries = [record.studyUid, ...this._studies.keys()].filter((uid, i, all) => all.indexOf(uid) === i).map((uid) => this.studyStore.getEntry(uid)).filter((e) => e && e.seriesList);
      const named = new Set(d.references.map((r) => r.sopInstanceUid));
      const all = entries.flatMap((entry) => entry.seriesList.filter((series) => !series.slide).map((series) => {
        const instances = DV.getSeriesImageInstances(series);
        return { entry, series, instances, hits: instances.filter((i) => named.has(i.sopInstanceUID)).length };
      })).filter((s) => s.instances.length && (s.hits || s.entry.studyInstanceUID === record.studyUid));
      const frames = new Set([d.frameOfReferenceUid, ...d.rois.map((r) => r.frameOfReferenceUid)].filter(Boolean));
      let best = null;
      for (const { entry, series, instances, hits } of all.sort((a, b) => b.hits - a.hits)) {
        if (best && hits < best.hits) break;
        const images = instances.flatMap((inst) => {
          const metadata = DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID);
          return Array.from({ length: DV.getFrameCountForInstance(inst) }, (_, frame) => imageOf(inst.sopInstanceUID, frame, metadata));
        }).filter((image) => image.geometry && frames.has(image.frameOfReference));
        const grid = DV.segmentationGridOf(images);
        if (!grid || grid.kind !== "planes") continue;
        const contours = DVSegmentationContours.fromStructureSet({ description: d, points, offsets }, { id: record.id, title: "", grid }); // eslint-disable-line no-undef
        const found = { hits, off: contours.off, grid, on: { study: entry.studyInstanceUID, series: series.seriesInstanceUID } };
        // Of several in one frame of reference, that with the most contours on its images.
        if (!best || found.off < best.off) best = found;
        if (hits && !best.off) break;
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
      const looks = new Map(record.model ? record.model.segments.map(({ slot, color, opacity, visible }) => [slot, { color, opacity, visible }]) : []);
      record.liesOn = lies;
      const title = this._nameOf({ ...record, title: record.seriesTitle }, d, d.structureSetName || d.contentDescription);
      const { model, contours, off } = DVSegmentationContours.fromStructureSet(structures, { id: record.id, title, grid: at.grid, on: at.on }); // eslint-disable-line no-undef
      for (const segment of model.segments) Object.assign(segment, looks.get(segment.slot));
      Object.assign(record, {
        model, contours, title, state: "ready", problem: off ? tn("{n} contour is on none of the images", "{n} contours are on none of the images", off) : "", kind: "rtstruct", warnings: d.warnings || [], patientId: d.patientId || "",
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
      const byPlane = new Map();
      for (const frame of frames) {
        if (!byPlane.has(frame.plane)) byPlane.set(frame.plane, []);
        byPlane.get(frame.plane).push(frame);
      }
      Object.assign(record, {
        model, title: name, state: "ready", problem: "", kind: d.type, warnings: d.warnings || [], patientId: d.patientId || "",
        // Which planes are still to be read, and what of each: {left: Map(plane -> frames), coming (asked for), wanted: [plane], running, at}
        loading: { left: byPlane, coming: new Set(), wanted: [], running: 0, values, at: 0, scale: d.type === "fractional" ? 255 / (d.maxFractionalValue || 255) : 1, total: byPlane.size },
      });
      if (d.type === "fractional") model.encoding = "fractional";
    }

    /** Whether all of it is read. */
    isWhole(record) {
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
        this.want(record, record.loading.at);
        await this._change();
      }
      return record;
    }

    bytes() {
      return this._bytes();
    }

    _bytes() {
      return this.all().reduce((n, r) => n + (r.model ? r.model.bytes : 0), 0);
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
              if (frame.slot === null) model.addLabels(frame.plane, placed, loading.values);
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
            this._tell(isDone && record.model === model ? [{ segmentation: record.id, what: "properties", by: "code" }] : []);
          });
      }
    }

    // ---- what to draw ----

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
      if (!model) return null;
      if (record.placesOf !== model) Object.assign(record, { placesOf: model, places: new Map() });
      const key = `${image.sop}/${image.frame}/${image.geometry ? image.geometry.position.join() : ""}`;
      if (!record.places.has(key)) record.places.set(key, M.planeFor(model.grid, image));
      return record.places.get(key);
    }

    shownFor(studyUid, image) {
      const out = [];
      this.records(studyUid);
      for (const record of this.all()) {
        if (!record.visible || record.state === "unshown" || record.state === "failed") continue;
        if (record.state === "listed" && record.studyUid === studyUid) this.describe(record);
        if (record.state !== "ready" || !this._isFor(record, studyUid, image.sop)) continue;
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
      const isWaiting = () => this.shownFor(studyUid, image).some(({ record, plane }) => !record.isPartial && record.loading && (record.loading.left.has(plane) || record.loading.coming.has(plane)));
      while (!this.closed && isWaiting()) await this._change();
    }

    // The next time anything is told.
    _change() {
      return new Promise((resolve) => {
        const off = this.on(() => {
          off();
          resolve();
        });
      });
    }

    /** Whether any segmentation of the study is of the image, shown or not. */
    isOnImage(record, studyUid, image) {
      return record.state === "ready" && this._isFor(record, studyUid, image.sop) && !!this.placeOn(record, image);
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

    setStyle(change) {
      const next = { ...this.style, ...change };
      if (!MODES.includes(next.mode)) next.mode = DEFAULT_STYLE.mode;
      next.width = Math.max(1, Math.min(6, Number(next.width) || DEFAULT_STYLE.width));
      next.opacity = Math.max(0, Math.min(1, Number.isFinite(Number(next.opacity)) ? Number(next.opacity) : DEFAULT_STYLE.opacity));
      this.style = next;
      try {
        if (this.storage) this.storage().setItem(STYLE_KEY, JSON.stringify(next));
      } catch {
        // a private window: it isn't remembered
      }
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
        const { study, series, sop } = model.on || {};
        return {
          id: record.id, title: record.title, readOnly: !!model.readOnly, saved: !record.isOwn || (record.savedVersion === model.version && !model.readOnly),
          on: { study: study || record.studyUid, series: series || "", ...(sop ? { sop } : {}) },
          extension: model.extension || null,
          visible: record.visible,
          segments: model.segments.map((s) => {
            const measured = this.isWhole(record) ? model.measure(s.slot) : null;
            return {
              uid: s.uid, label: s.label ? { ...s.label } : this.labelFor(s), name: s.name, color: M.rgbToHex(s.color), visible: s.visible, locked: s.locked,
              source: { ...s.source }, edited: s.edited, frames: measured ? measured.planes : 0,
              volumeMl: measured ? measured.volumeMl : null, areaMm2: measured ? measured.areaMm2 : null,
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
        return segment ? null : 0;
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
      const byName = search((entry, inst) => {
        const source = named.find((s) => s.sop === inst.sopInstanceUID);
        return source ? source.frame : -1;
      });
      if (byName || record.model.grid.kind !== "planes") return byName;
      return search((entry, inst) => {
        if (entry.studyInstanceUID !== record.studyUid) return -1;
        const metadata = DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID);
        for (let frame = 0; frame < DV.getFrameCountForInstance(inst); frame++) {
          const place = this.placeOn(record, imageOf(inst.sopInstanceUID, frame, metadata));
          if (place && place.plane === plane) return frame;
          if (!place && frame === 0 && !imageOf(inst.sopInstanceUID, 0, metadata).geometry) return -1;
        }
        return -1;
      });
    }

    /** Where the images are that its planes are of, as [x, y, z] of each: also those that it has nothing on. */
    placesOfSource(record) {
      const { grid } = record.model;
      const named = new Set(grid.planes.flatMap((p) => p.sources.map((s) => s.sop)));
      const entry = this.studyStore.getEntry(record.studyUid);
      const series = ((entry && entry.seriesList) || []).find((s) => DV.getSeriesImageInstances(s).some((i) => named.has(i.sopInstanceUID)));
      if (!series) return [];
      const instances = DV.getSeriesImageInstances(series);
      const kept = record.sourcePlaces;
      if (kept && kept.series === series && kept.count === instances.length && kept.metadata === entry.metadata) return kept.places;
      const places = [];
      for (const inst of instances) {
        const metadata = DV.findInstanceMetadataInStudy(entry.metadata, inst.seriesInstanceUID, inst.sopInstanceUID);
        for (let frame = 0; frame < DV.getFrameCountForInstance(inst); frame++) {
          const { geometry } = imageOf(inst.sopInstanceUID, frame, metadata);
          if (geometry) places.push(geometry.position);
        }
      }
      record.sourcePlaces = { series, count: instances.length, metadata: entry.metadata, places };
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
      const used = [...new Set(record.model.layers.flatMap((layer) => [...layer.planes.keys()]))].sort((a, b) => a - b);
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

    async _showImage(pane, { entry, seriesIndex, series, instance, frame }) {
      const studyUid = entry.studyInstanceUID;
      const isThere = pane.studyEntry && pane.studyEntry.studyInstanceUID === studyUid && pane.selectedSeries === series;
      if (!isThere) await this.grid.activateSeriesInPane(this.grid.controllers.indexOf(pane), studyUid, seriesIndex);
      if (this.closed || pane.destroyed) return false;
      if (series.slide) return true;
      const now = pane.getViewState && isThere ? pane.getViewState({}) : null;
      const ref = DVViewState.buildReference({
        studyUid, seriesUid: series.seriesInstanceUID, sopUid: instance.sopInstanceUID, sopClass: instance.sopClassUID,
        frameIndex: frame, frameCount: DV.getFrameCountForInstance(instance), seriesNumber: series.seriesNumber, instanceNumber: instance.InstanceNumber,
        view: now && !now.mpr ? now : undefined,
      });
      return !!(await pane.applyViewState(ref, { byReader: true }));
    }

    /**
     * The reader chose a series that is a segmentation: it is shown on its images, in the pane. false: the series isn't one, or there is nothing
     * to show it on, which the pane then says of the series.
     */
    async openSeries(controller, entry, seriesIndex) {
      const series = entry.seriesList[seriesIndex];
      if (!series || !series.representative || series.representative.kind !== "segmentation") return false;
      const own = this.records(entry.studyInstanceUID).filter((r) => (series.instances || []).some((inst) => inst.sopInstanceUID === r.sop));
      const attempt = controller._readerAttempt;
      for (const record of own) {
        await this.describe(record);
        if (this.closed || controller.destroyed || controller._readerAttempt !== attempt) return true; // the reader went on to something else
        if (record.state !== "ready") continue;
        if (await this.goTo({ segmentation: record.id }, { controller, by: "reader" })) {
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
      if (!series || !series.representative || series.representative.kind !== "segmentation") return "";
      const own = this.all().filter((r) => (series.instances || []).some((inst) => inst.sopInstanceUID === r.sop));
      return own.map((r) => r.problem).find(Boolean) || t("The images it belongs to are not in this study");
    }
  }

  /** The kind of object that a record is saved as (StoredObjectKind). */
  const kindOf = (record) => (record.model && record.model.encoding === "rtstruct" ? "rtstruct" : "seg");

  Object.assign(DV, { segmentationKindOf: kindOf, SEGMENTATION_MAX_BYTES: MAX_BYTES, SegmentationStore, segmentationImageOf: imageOf, segmentationDate: dateOf, SEGMENTATION_STYLE: DEFAULT_STYLE });
  if (DV.studyViews) {
    DV.studyViews.register({
      name: "the segmentations",
      shows: ["#segments-list"],
      replaced: ({ sops }) => DV.segmentations && DV.segmentations.replaced(sops),
      reread: ({ studyUid }) => DV.segmentations && DV.segmentations.refresh(studyUid),
    });
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { SegmentationStore, imageOf, DEFAULT_STYLE, MAX_BYTES };
})((globalThis.DV = globalThis.DV || {}));
