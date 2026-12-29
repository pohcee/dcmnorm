/**
 * Measurements as working copies and as GSPS. Every change of the user's own records is handed to the save hook,
 * DVHooks.onMeasurementsChanged(records) (src/viewer/hooks.js; study-save.js listens to keep the draft, and a host may too),
 * as the working-set records workspaceRecords returns. Stored as one Grayscale Softcopy Presentation State per image series
 * (src/viewer/study-save.js, through the sink). MPR records stay working copies (a GSPS cannot point at a reformatted plane).
 *
 *   - record.gsps: the GSPS SOP Instance UID the record is stored in, set from the server's answer (report references point
 *     at it, measurement.gsps); an edit clears it and the record is unsaved again.
 *   - Stored measurements of the study: measurement presentation states the viewer's metadata lists (ContentLabel
 *     DV_MEASURE; the record JSON is the creator's private element
 *     (0099,xx10), found through src/viewer/private-tags.js): all of a person's for a series that no object of theirs
 *     replaces, together, as two computers may have saved without knowing of each other. One measurement that is in two
 *     of them with different contents is there as two versions (record.versionOf), unless one was made from the other
 *     (record-versions.js lineage). Another user's are shown read-only (record.readOnly, record.owner) by hydrate; the
 *     user's own by the save controller (measurement-part.js), which knows what isn't saved yet. A pane that shows such
 *     an object draws the records as they read now, not what was saved of them (savedIn, ofWhich, isReadBack); one that
 *     could not be read back is drawn as it was written.
 *   - A saved text says what was true then. Where it would now read otherwise (a corrected patient weight, an object from
 *     before its unit was written) the user's own record counts as changed and is saved again (planSeriesSave). Where that
 *     can't be told (its image isn't shown), an unchanged record keeps the text it has as long as that holds (putText):
 *     each text is saved with what its mean was made from (made).
 *
 * Global `DVMeasurementSave` (classic script, after measurements.js; utils.js hasPerm in the browser):
 *   DVMeasurementSave.init({studyUid, grid, studyStore, source}) | ownRecords | studyRecords | claimOwn(me) | releaseOwn(old)
 *   | workspaceRecords | applyRecords(list) | applyStored({id: sop}) | contentReplaced(sops) | replaceOwn(Map id -> record | null)
 *   | takeRemoved() | ownStored(metadata, me, {more, notes}) | forget(metadata) | hydrate({me, onDone}): other users'
 * The save itself is src/viewer/study-save.js (DVStudySave): it plans with planSeriesSave, builds the GSPS, stores them
 * through the sink and calls applyStored / hydrate.
 * Pure helpers (node tests, test/objects-gsps.test.js, test/study-save.test.js): imageFacts, toRequestMeasurement,
 * toWorkspaceRecord, recordFromWorkspace, recordsFromMetadata, storedOwnFrom, planSeriesSave, sopIndex, tokenOf,
 * withIds.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports)
    module.exports = factory(require("./measurements"), require("./private-tags"), require("./record-versions"));
  else root.DVMeasurementSave = factory(root.DVMeasurements, root.DVPrivateTags, root.DVRecordVersions);
})(typeof globalThis !== "undefined" ? globalThis : this, function (Measurements, PrivateTags, Versions) {
  "use strict";

  const CONTENT_LABEL = "DV_MEASURE";
  const CONTENT_LABELS = [CONTENT_LABEL]; // the labels read
  const MAX_VIEW_JSON = 4000; // a larger stored view is refused by the working set's server; it only reopens the view

  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  function firstNumber(raw) {
    if (raw == null) return null;
    const v = Array.isArray(raw) ? raw[0] : typeof raw === "string" ? raw.split("\\")[0] : raw;
    const n = typeof v === "number" ? v : v === undefined || v === null || String(v).trim() === "" ? NaN : Number(v);
    return Number.isFinite(n) ? n : null;
  }
  // What isn't text in the place of one (a damaged object's) counts as absent.
  const textOf = (value) => (typeof value === "string" ? value : "");
  const firstString = (raw) => String(Array.isArray(raw) ? raw[0] || "" : raw == null ? "" : raw).split("\\")[0].trim();
  const int = (v) => {
    const n = firstNumber(v);
    return n !== null && Number.isInteger(n) ? n : undefined;
  };
  const r3 = (v) => Math.round(v * 1000) / 1000;

  // A two-number DICOM value ([a, b] or "a\\b") -> [a, b] when both are positive, else null.
  function positivePair(raw) {
    const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split("\\") : [];
    const a = firstNumber(list[0]);
    const b = firstNumber(list[1]);
    return a > 0 && b > 0 ? [a, b] : null;
  }
  const seqItems = (v) => (Array.isArray(v) ? v : isObj(v) ? [v] : []);
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);

  // The image's pixel aspect (vertical\horizontal pixel size) as reduced integers, or null when square or unknown: from the
  // image's own attributes (PixelSpacing, the functional groups' PixelMeasures, ImagerPixelSpacing, then PixelAspectRatio),
  // never from a user calibration. A GSPS's PresentationPixelAspectRatio must carry it (SCALE TO FIT applies that ratio).
  function pixelAspectOf(m, record) {
    let pair = positivePair(m.PixelSpacing);
    if (!pair) {
      const frame = int(record && record.frameIndex) || 0;
      for (const group of [seqItems(m.PerFrameFunctionalGroupsSequence)[frame], seqItems(m.SharedFunctionalGroupsSequence)[0]]) {
        const measures = group && seqItems(group.PixelMeasuresSequence)[0];
        pair = measures ? positivePair(measures.PixelSpacing) : null;
        if (pair) break;
      }
    }
    pair = pair || positivePair(m.ImagerPixelSpacing) || positivePair(m.PixelAspectRatio);
    if (!pair) return null;
    const a = Math.round(pair[0] * 1000);
    const b = Math.round(pair[1] * 1000);
    if (!(a > 0) || !(b > 0) || a === b) return null;
    const g = gcd(a, b);
    return [a / g, b / g];
  }

  // What the GSPS needs about the measured image (the api has no per-instance pixel metadata): size, photometric, rescale,
  // pixel aspect, and the window the record was drawn with (else the image's own default window).
  function imageFacts(md, record) {
    const m = isObj(md) ? md : {};
    const out = {};
    const rows = int(m.Rows);
    const columns = int(m.Columns);
    if (rows) out.rows = rows;
    if (columns) out.columns = columns;
    const photometric = firstString(m.PhotometricInterpretation).toUpperCase();
    if (/^[A-Z0-9_ ]{1,16}$/.test(photometric)) out.photometric = photometric;
    const slope = firstNumber(m.RescaleSlope);
    const intercept = firstNumber(m.RescaleIntercept);
    if (slope !== null && intercept !== null) {
      out.rescaleSlope = slope;
      out.rescaleIntercept = intercept;
      const type = firstString(m.RescaleType);
      if (type && type.length <= 16) out.rescaleType = type;
    }
    const aspect = pixelAspectOf(m, record);
    if (aspect) out.pixelAspect = aspect;
    const vw = record && record.view && isObj(record.view.window) ? record.view.window : null;
    let center = vw ? firstNumber(vw.center) : null;
    let width = vw ? firstNumber(vw.width) : null;
    if (center === null || !(width > 0)) {
      center = firstNumber(m.WindowCenter);
      width = firstNumber(m.WindowWidth);
    }
    if (center !== null && width > 0) out.window = { center: r3(center), width: r3(width) };
    return out;
  }

  // What a slide SR needs of the slide's base level: the size of its Total Pixel Matrix.
  function slideFacts(md) {
    const m = isObj(md) ? md : {};
    const rows = int(m.TotalPixelMatrixRows);
    const columns = int(m.TotalPixelMatrixColumns);
    return rows && columns ? { rows, columns } : {};
  }

  // One store record -> the request's measurement (the GSPS annotations request; a slide's: the slide SR's, with space
  // "slide", its tracking uid and a count point's class), or null for an MPR record.
  function toRequestMeasurement(record, md) {
    if (!record || record.space === "patient" || !record.sopUid || !record.seriesUid) return null;
    const slide = record.space === "slide";
    const out = { id: record.id, type: record.type, series: record.seriesUid, sop: record.sopUid };
    if (slide) {
      out.space = "slide";
      if (typeof record.uid === "string" && record.uid) out.uid = record.uid;
      if (record.type === "count") out.cls = Number.isInteger(record.cls) && record.cls >= 0 ? record.cls : 0;
    }
    if (record.sopClass) out.sopClass = record.sopClass;
    const frameCount = int(record.frameCount);
    const frameIndex = int(record.frameIndex) || 0;
    // On all frames: a reference to the whole image, without a frame.
    if (record.allFrames) out.allFrames = true;
    else if ((frameCount && frameCount > 1) || frameIndex > 0) out.frame = frameIndex + 1;
    if (frameCount && frameCount >= 1) out.frameCount = frameCount;
    out.points = (record.points || []).map((p) => [r3(p[0]), r3(p[1])]);
    if (record.type !== "text" && record.type !== "arrow" && record.type !== "count" && Measurements) {
      const label = Measurements.describe(record, md || undefined).short;
      if (label) out.label = label.slice(0, 128);
    }
    if (record.text) out.text = String(record.text).slice(0, 256);
    if (record.versionOf) out.versionOf = record.versionOf;
    const cal = record.cal;
    if (cal && cal.colMm > 0 && cal.rowMm > 0) {
      out.cal = { calibrated: !!cal.calibrated, colMm: cal.colMm, rowMm: cal.rowMm };
      if (cal.source) out.cal.source = String(cal.source).slice(0, 64);
      if (Measurements ? Measurements.isAtDetector(record, md || undefined) : cal.detector) out.cal.detector = true;
    }
    const inst = int(record.instanceNumber);
    if (inst !== undefined) out.instanceNumber = inst;
    const ser = int(record.seriesNumber);
    if (ser !== undefined) out.seriesNumber = ser;
    if (record.modality) out.modality = String(record.modality).slice(0, 16);
    out.image = slide ? slideFacts(md) : imageFacts(md, record);
    return out;
  }

  // One store record -> what the working set keeps (the save hook's record): the GSPS request's fields plus what restores it.
  function toWorkspaceRecord(record, md) {
    if (!record) return null;
    if (record.space === "patient") {
      const out = { ...(record.versionOf ? { versionOf: record.versionOf } : {}), id: record.id, type: record.type, space: "patient", points: (record.points || []).map((p) => [p[0], p[1], p[2]]), plane: record.plane || undefined };
      if (record.seriesUid) out.series = record.seriesUid;
      if (record.text) out.text = String(record.text).slice(0, 256);
      const ser = int(record.seriesNumber);
      if (ser !== undefined) out.seriesNumber = ser;
      if (record.modality) out.modality = String(record.modality).slice(0, 16);
      if (record.view && JSON.stringify(record.view).length <= MAX_VIEW_JSON) out.view = record.view;
      if (record.createdAt) out.createdAt = record.createdAt;
      if (record.planeSop) out.planeSop = record.planeSop;
      return out;
    }
    const out = toRequestMeasurement(record, md);
    if (!out) return null;
    putText(out, record, md);
    // Before the study's metadata is in, a restored record still has the facts it was saved with.
    if (!out.image || !out.image.rows || !out.image.columns) out.image = record.imageFacts || undefined;
    if (!out.image) delete out.image;
    if (record.view && JSON.stringify(record.view).length <= MAX_VIEW_JSON) out.view = record.view;
    if (record.createdAt) out.createdAt = record.createdAt;
    return out;
  }

  // What a measurement is stored with that this viewer knows. Anything else (a later viewer's) it keeps as it is, as long as it
  // writes the measurement and its text as they were (record.told.more).
  const KNOWN = new Set(["id", "type", "series", "sop", "sopClass", "points", "frame", "allFrames", "frameCount", "instanceNumber", "seriesNumber", "modality",
    "label", "text", "cal", "versionOf", "made", "stats", "more", "view", "createdAt", "image", "space", "plane", "uid", "cls"]);

  // What a mean was made from, as it was stored, or undefined: {factor, unit, content?} (unitOf, contentOf).
  function madeFrom(made) {
    if (!isObj(made) || !Number.isFinite(made.factor) || typeof made.unit !== "string") return undefined;
    return { factor: made.factor, unit: made.unit, ...(made.content && typeof made.content === "string" ? { content: made.content } : {}) };
  }

  // The numbers of a region as they are written: {mean, sd, min, max, unit, ucum}, or undefined.
  function numbersOf(stats) {
    if (!isObj(stats) || !["mean", "sd", "min", "max"].every((k) => Number.isFinite(stats[k]))) return undefined;
    const { mean, sd, min, max, unit, ucum } = stats;
    return { mean, sd, min, max, unit: textOf(unit), ucum: textOf(ucum) };
  }

  // The text of a stored measurement, with what belongs to it (isTrue).
  function toldOf(m) {
    const more = isObj(m.more) ? m.more : Object.fromEntries(Object.entries(m).filter(([key]) => !KNOWN.has(key)));
    const made = madeFrom(m.made);
    const stats = numbersOf(m.stats);
    return { of: Versions.markToken(m), text: textOf(m.label), ...(made ? { made } : {}), ...(stats ? { stats } : {}), ...(Object.keys(more).length ? { more } : {}) };
  }

  const blankDerived = () => ({ stats: null, statsState: null, statsSig: null, geom: 1 });

  // What a stored measurement (the GSPS JSON or the working set) gives the store. gsps: the object it is in, if any.
  function imageRecord(m, studyUid, { gsps, metadataFor } = {}) {
    const frameIndex = Number.isInteger(m.frame) && m.frame >= 1 ? m.frame - 1 : 0;
    const record = {
      id: m.id,
      type: m.type,
      studyUid,
      seriesUid: m.series,
      seriesNumber: m.seriesNumber,
      modality: m.modality || "",
      space: m.space === "slide" ? "slide" : "image",
      points: m.points.map((p) => [Number(p[0]), Number(p[1])]),
      text: textOf(m.text),
      view: m.view || null,
      ...blankDerived(),
      sopUid: m.sop,
      sopClass: m.sopClass,
      frameIndex,
      frameCount: m.frameCount || 1,
      instanceNumber: m.instanceNumber,
      gsps: gsps || null,
    };
    if (m.allFrames === true) record.allFrames = true;
    record.told = toldOf(m);
    if (m.space === "slide") {
      if (typeof m.uid === "string" && m.uid) record.uid = m.uid;
      if (m.type === "count") record.cls = Number.isInteger(m.cls) && m.cls >= 0 ? m.cls : 0;
    }
    if (m.createdAt) record.createdAt = m.createdAt;
    if (typeof m.versionOf === "string" && m.versionOf) record.versionOf = m.versionOf;
    record.cal = isObj(m.cal) && m.cal.colMm > 0 && m.cal.rowMm > 0
      ? { calibrated: !!m.cal.calibrated, colMm: m.cal.colMm, rowMm: m.cal.rowMm, source: m.cal.source || "saved", ...(m.cal.detector ? { detector: true } : {}) }
      : m.space === "slide" ? null : Measurements.resolveCalibration(metadataFor ? metadataFor(m.sop) : null, { frameIndex, points: record.points });
    return record;
  }

  // A working-set entry -> a store record, or null for what this viewer has no tool for.
  function recordFromWorkspace(m, studyUid, { metadataFor } = {}) {
    if (!isObj(m) || !Measurements || !Measurements.TOOLS[m.type] || !Array.isArray(m.points)) return null;
    if (m.space !== "patient") return { ...imageRecord(m, studyUid, { metadataFor }), ...(isObj(m.image) ? { imageFacts: m.image } : {}) };
    return {
      id: m.id,
      type: m.type,
      studyUid,
      seriesUid: m.series,
      seriesNumber: m.seriesNumber,
      modality: m.modality || "",
      space: "patient",
      points: m.points.map((p) => [Number(p[0]), Number(p[1]), Number(p[2])]),
      plane: m.plane,
      text: textOf(m.text),
      view: m.view || null,
      ...(typeof m.planeSop === "string" && m.planeSop ? { planeSop: m.planeSop } : {}),
      ...blankDerived(),
      ...(m.createdAt ? { createdAt: m.createdAt } : {}),
      ...(typeof m.versionOf === "string" && m.versionOf ? { versionOf: m.versionOf } : {}),
    };
  }

  // What a store record says, as a word (record-versions.js): the same before and after it was stored.
  const tokenOf = (r) =>
    Versions.markToken({ ...r, sop: r.sopUid, series: r.seriesUid, frame: (r.frameIndex || 0) + 1 });

  // A slide SR of the viewer (src/core/objects/slide-sr.js): a Comprehensive SR whose marker's set is "slide:<series>".
  const COMPREHENSIVE_SR = "1.2.840.10008.5.1.4.1.1.88.33";
  function isSlideSr(inst) {
    if (firstString(inst.SOPClassUID) !== COMPREHENSIVE_SR) return false;
    const marker = markerOf(inst);
    return !!marker && /^slide:/.test(String(marker.set || ""));
  }

  function parseStored(inst) {
    if (!isObj(inst) || !(CONTENT_LABELS.includes(firstString(inst.ContentLabel)) || isSlideSr(inst))) return null;
    const text = PrivateTags.privateText(inst, PrivateTags.ELEMENT_RECORDS);
    if (typeof text !== "string") return null;
    try {
      const json = JSON.parse(text);
      return json && json.v === 1 && Array.isArray(json.measurements) && typeof json.series === "string" ? json : null;
    } catch (err) {
      return null;
    }
  }

  /** The measurements in one of the viewer's objects: Map image sop -> [{root, token}], or null for any other object. */
  function savedIn(inst) {
    const json = parseStored(inst);
    if (!json) return null;
    const out = new Map();
    for (const m of json.measurements.filter(isObj)) out.set(m.sop, [...(out.get(m.sop) || []), { root: Versions.rootOf(m.id), token: Versions.markToken(m), m }]);
    return out;
  }

  // How far a drawing is from being `points`: the largest difference of a coordinate.
  const farthest = (drawn, points) =>
    drawn.length === points.length ? Math.max(...points.flatMap((p, i) => [Math.abs(p[0] - drawn[i][0]), Math.abs(p[1] - drawn[i][1])])) : Infinity;

  /**
   * Which of an image's saved measurements (`list`, savedIn) each drawing of the object is of. drawn: [{points} | {text,
   * at: [x, y]}], as the object has them. -> per drawing the measurement, or null for one of none that this viewer can
   * read; null: they can't be told apart, as what is drawn isn't what the measurements say
   */
  function ofWhich(list, drawn) {
    const { measurementShapes, measurementText } = globalThis.DVObjects || {};
    if (!measurementShapes) return null;
    const whose = drawn.map(() => null);
    const take = (saved, distance) => {
      let best = -1;
      let least = Infinity;
      drawn.forEach((d, i) => {
        const far = whose[i] ? Infinity : distance(d);
        if (far < least) [best, least] = [i, far];
      });
      if (best >= 0) whose[best] = saved;
      return best >= 0;
    };
    for (const saved of list.filter(({ m }) => drawable(m))) {
      const { m } = saved;
      for (const { points } of measurementShapes(m)) {
        const isTaken = take(saved, (d) => {
          const far = d.points ? farthest(d.points, points) : Infinity;
          return far < 0.01 ? far : Infinity; // written as 32 bit floats
        });
        if (!isTaken) return null;
      }
      const text = measurementText(m);
      // Of several that say the same, the one beside the measurement.
      const right = Math.max(...m.points.map((p) => p[0]));
      const top = Math.min(...m.points.map((p) => p[1]));
      if (text && !take(saved, (d) => (String(d.text || "").trim() === text ? Math.hypot(d.at[0] - right, d.at[1] - top) : Infinity))) return null;
    }
    return whose;
  }

  // The marker of one of the viewer's objects ({user, set, supersedes, ...}), or null.
  function markerOf(inst) {
    try {
      const marker = JSON.parse(PrivateTags.privateText(inst, PrivateTags.ELEMENT_MARKER) || "null");
      return isObj(marker) ? marker : null;
    } catch (err) {
      return null;
    }
  }

  const drawable = (m) => isObj(m) && !!Measurements && !!Measurements.TOOLS[m.type] && Array.isArray(m.points);

  // The stored measurement objects of the study, replaced ones and tombstones too, as record-versions.js lineage takes
  // them: [{sop, owner, save, series, supersedes, records, versions: [{root, id, token, at, m}]}]. Kept with the
  // metadata, as common.js keeps its scan.
  const read = new WeakMap();
  function storedObjects(metadata) {
    if (!isObj(metadata)) return [];
    const print = ((metadata.series || []).map((s) => ((s && s.instances) || []).length)).join();
    const kept = read.get(metadata);
    if (kept && kept.print === print && kept.series === metadata.series) return kept.list;
    const list = [];
    for (const series of metadata.series || []) {
      for (const inst of series.instances || []) {
        const json = parseStored(inst);
        if (!json) continue;
        const marker = markerOf(inst) || {};
        list.push(storedObject({ sop: firstString(inst.SOPInstanceUID), marker, records: json }));
      }
    }
    read.set(metadata, { print, series: metadata.series, list });
    return list;
  }

  // {sop, marker, records} as one of those: what this session stored and the study doesn't list, too.
  function storedObject({ sop, marker, records }) {
    const owner = String((records && records.by) || marker.user || "").toLowerCase();
    const at = String((records && records.savedAt) || marker.savedAt || "");
    const list = records && Array.isArray(records.measurements) ? records.measurements.filter(drawable) : [];
    const series =
      records && typeof records.series === "string" ? records.series : String(marker.set || "").replace(/^(gsps|slide):/, "");
    return {
      sop,
      owner,
      series,
      save: `${(records && records.saveId) || sop}\n${series}`,
      records,
      // Only what is the same person's is replaced (study-store.js supersededSopUids).
      supersedes:
        Array.isArray(marker.supersedes) && String(marker.user || "").toLowerCase() === owner ? marker.supersedes : [],
      versions: list.map((m) => ({
        root: Versions.rootOf(m.id),
        id: String(m.id),
        token: Versions.markToken(m),
        at,
        m,
      })),
      // What its save deleted of the series (in each object of the save, as one may be stored without the others).
      deleted: (records && Array.isArray(records.deleted) ? records.deleted : [])
        .filter((d) => d && typeof d.id === "string" && typeof d.token === "string")
        .map((d) => ({ root: Versions.rootOf(d.id), token: d.token })),
    };
  }

  /**
   * `owner`'s stored measurements: record-versions.js lineage, each head with `record` (a store record, record.gsps the
   * object it is in). more: objects ({sop, marker, records}) that the study doesn't list; notes: the owner's.
   */
  function storedLineage(metadata, owner, { more = [], notes, studyUid, metadataFor } = {}) {
    const listed = storedObjects(metadata).filter((o) => o.owner === owner);
    const have = new Set(listed.map((o) => o.sop));
    const objects = [...listed, ...more.filter((o) => !have.has(o.sop)).map(storedObject)];
    const found = Versions.lineage(objects, notes);
    for (const v of found.heads) v.record = { ...imageRecord(v.m, studyUid, { gsps: v.sops[0], metadataFor }), owner };
    return { ...found, objects };
  }

  // The ids of an owner's heads: the first of a record keeps the one that it was stored with, if it is free
  // (taken(id)); another is a version beside it. -> the heads, each with its `record` complete
  function withIds(heads, taken) {
    const count = new Map();
    for (const v of heads) count.set(v.root, (count.get(v.root) || 0) + 1);
    const used = new Set();
    const free = (id) => !used.has(id) && !taken(id);
    for (const v of heads.slice().sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))) {
      let id = [v.id, v.root].find(free) || Versions.versionId(v.root, v.token);
      while (!free(id)) id += "0";
      used.add(id);
      v.record = { ...v.record, id };
      if (id === v.root) delete v.record.versionOf;
      else if (count.get(v.root) > 1) v.record.versionOf = v.root;
    }
    return heads;
  }

  /**
   * The study metadata ({series: [{instances: [...]}]}) -> store records of every save in force. record.owner is the
   * user who saved it. One measurement in two versions is there twice, with record.versionOf on the second.
   * metadataFor(sop) gives an image's metadata (calibration when the record did not keep it).
   */
  function recordsFromMetadata(metadata, studyUid, { metadataFor, me = "" } = {}) {
    const owners = [...new Set(storedObjects(metadata).map((o) => o.owner))].sort((a, b) => (b === me) - (a === me));
    const used = new Set();
    return owners.flatMap((owner) => {
      const heads = withIds(storedLineage(metadata, owner, { studyUid, metadataFor }).heads, (id) => used.has(id));
      for (const v of heads) used.add(v.record.id);
      return heads.map((v) => v.record);
    });
  }

  // The GSPS skip rule (src/core/objects/gsps.js measurementGspsSkip, an ES module: DVObjects in the page).
  function gspsSkipFn(given) {
    if (typeof given === "function") return given;
    const objects = typeof globalThis !== "undefined" ? globalThis.DVObjects : null;
    if (objects && typeof objects.measurementGspsSkip === "function") return objects.measurementGspsSkip;
    throw new Error("DVObjects.measurementGspsSkip is not loaded");
  }

  /**
   * The user's own stored measurement GSPS (DVObjects.ownInForce(metadata, user, "gsps:")) -> planSeriesSave's storedOwn:
   * [{sop, save, series, ids, images, texts}]. save: the save it was written in; series: the image series; ids: the record ids it
   * keeps; texts: [[what a record says (textKey), the text saved for it]]; images: the images its records are on (exactly what it references), as EmptyImage {sop, sopClass, image} with image = imageFacts of metadataFor(sop): what a tombstone over it references.
   */
  function storedOwnFrom(latest, { metadataFor } = {}) {
    const out = [];
    for (const o of latest || []) {
      if (!o || !o.sop) continue;
      const rec = isObj(o.records) ? o.records : {};
      const list = Array.isArray(rec.measurements) ? rec.measurements.filter(isObj) : [];
      const series = typeof rec.series === "string" && rec.series ? rec.series : String(o.set || "").replace(/^(gsps|slide):/, "");
      // A slide SR's: what its tombstone references is the base level, of which no image facts are needed.
      const slide = rec.kind === "slide" || /^slide:/.test(String(o.set || (o.marker && o.marker.set) || ""));
      const images = [];
      const seen = new Set();
      for (const m of list) {
        if (!m.sop || seen.has(m.sop)) continue;
        seen.add(m.sop);
        images.push({ sop: m.sop, sopClass: m.sopClass, image: slide ? slideFacts(metadataFor ? metadataFor(m.sop) : null) : imageFacts(metadataFor ? metadataFor(m.sop) : null, null) });
      }
      out.push({ ...(slide ? { slide: true } : {}), sop: o.sop, save: typeof rec.saveId === "string" && rec.saveId ? rec.saveId : o.sop, series, ids: list.map((m) => String(m.id)), images, texts: list.map((m) => [textKey(m.id, Versions.markToken(m)), textOf(m.label)]) });
    }
    return out;
  }

  const textKey = (id, token) => `${Versions.rootOf(id)}\n${token}`;

  // Whether `md` is all of the image's header: until that is here the study lists the image with a part of it. The source knows
  // (StudySource.instanceState's headed). Of one that doesn't say it, a part has no Modality, or is a PET's without Units:
  // a PET whose file has none then counts as a part for good.
  function isWhole(md, studyUid, sopUid) {
    if (!md) return false;
    const source = ctx && ctx.source;
    const state = source && typeof source.instanceState === "function" ? source.instanceState(studyUid, sopUid) : null;
    if (state && typeof state.headed === "boolean") return state.headed && !(DV.studyArrival && DV.studyArrival.isBehind(studyUid, sopUid));
    const modality = firstString(md.Modality);
    return !!modality && (modality !== "PT" || !!firstString(md.Units));
  }

  // Enough of a header to say what exact numbers of the shown image are, or a length.
  const isHeader = (md) => !!(md && firstString(md.Modality));

  // What `record` reads now can be told: its image is here, and its numbers are exact.
  function isCertain(record, md) {
    const { studyArrival } = DV;
    if (!isHeader(md) || record.outdated || (studyArrival && studyArrival.isBehind(record.studyUid, record.sopUid))) return false;
    if (!Measurements.isRoi(record.type) || record.allFrames) return true; // on all frames it has no mean
    return !!record.stats && Number.isFinite(record.stats.mean) && !record.stats.approximate;
  }

  // The factor and the unit of the values of an image (suv.js), as far as its header says.
  function unitOf(md) {
    const { factor, unit } = DV.pixelUnit(md);
    return { factor, unit };
  }

  // But for rounding: one that is corrected for decay may differ in its last digits from one browser to another.
  const isSameFactor = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b));

  // The host's mark of the content of the image that `record` is on (StudySource.contentOf), "" from a source without marks.
  function contentOf(record) {
    const source = ctx && ctx.source;
    return (source && typeof source.contentOf === "function" && source.contentOf(record.studyUid, record.sopUid)) || "";
  }

  // What a mean of now is made from.
  function madeNow(record, md) {
    const content = contentOf(record);
    return { ...unitOf(md), ...(content ? { content } : {}) };
  }

  // How often the content was replaced since the study was opened, for what came without a mark.
  const contentsOf = (sop) => (ctx && ctx.contents.get(sop)) || 0;

  /**
   * Whether the text that `record` came with (record.told: {of: the measurement's token, text, made: what its mean was made
   * from, content: contentsOf its image, more}) still holds: all that it was made from is known to be the same. The rescale isn't
   * among it: it is the file's alone, also where a host corrects a header (dicom-json.js mergeHeader), so another one is
   * another content. An object of an earlier version has no `made`: then nothing may have changed since the study was opened,
   * and the unit in the text is the one of now. What isn't here, a header or a mark, says nothing against it.
   */
  function isTrue({ text, made, content }, record, md) {
    const value = / mean \S+(?: (.*))?$/.exec(text);
    if (!value) return true;
    const { studyArrival } = DV;
    if (record.outdated || (content || 0) !== contentsOf(record.sopUid)) return false;
    if (studyArrival && studyArrival.isCorrected(record.studyUid, record.sopUid)) return false;
    const mark = made && made.content && contentOf(record);
    if (mark && mark !== made.content) return false;
    if (!isWhole(md, record.studyUid, record.sopUid)) return true;
    const now = unitOf(md);
    const then = made || (ctx && ctx.units.get(record.sopUid));
    if (then && (!isSameFactor(then.factor, now.factor) || then.unit !== now.unit)) return false;
    return !!made || (value[1] || "") === DV.pixelUnit(md, record.modality).unit;
  }

  /**
   * Gives `req`, what a save or a draft writes of `record`, its text (label), what the mean in it was made from (made) and the
   * region's numbers (stats).
   * Where what it reads now can't be told (isCertain) that is the text it came with, if it still holds, else the one without a
   * mean: a missing number is right, a wrong one isn't.
   */
  function putText(req, record, md) {
    const told = record.told && record.told.of === tokenOf(record) ? record.told : null;
    if (req.label) chooseText(req, record, md, told);
    if (told && told.more && told.text === (req.label || "")) req.more = told.more;
  }

  function chooseText(req, record, md, told) {
    if (Measurements.isRoi(record.type) && record.stats && isHeader(md)) {
      req.made = madeNow(record, md);
      const stats = numbersOf(Measurements.statisticsOf(record, md));
      if (stats) req.stats = stats;
    }
    if (isCertain(record, md) || (!told && !record.outdated)) return;
    delete req.made;
    delete req.stats;
    if (told && told.text && isTrue(told, record, md)) {
      req.label = told.text;
      if (told.made) req.made = told.made;
      if (told.stats) req.stats = told.stats;
    } else req.label = Measurements.describe({ ...record, stats: null }, md || undefined).short.slice(0, 128);
  }

  // What a save wrote of each measurement: Map id -> record.told, once it is stored (applyStored).
  const toldIn = (plan) =>
    new Map(Object.values(plan).flatMap(({ measurements }) => measurements).map((m) => [String(m.id), {
      of: Versions.markToken(m), text: m.label || "", made: m.made, stats: m.stats, more: m.more, content: contentsOf(m.sop),
    }]));

  // The factors and units that the study says, each image's first: a later one is a correction in this session.
  function noteUnits(metadata) {
    for (const series of (ctx && metadata && metadata.series) || []) {
      for (const inst of series.instances || []) {
        const sop = inst && firstString(inst.SOPInstanceUID);
        if (sop && !ctx.units.has(sop) && isWhole(inst, ctx.studyUid, sop)) ctx.units.set(sop, unitOf(inst));
      }
    }
  }

  // The images' content was replaced: no text made of the old one holds.
  function contentReplaced(sops) {
    if (ctx) for (const sop of sops) ctx.contents.set(sop, contentsOf(sop) + 1);
  }

  // The same length, whether or not it is said to be the one on the detector.
  const plain = (text) => text.replace(" (detector)", "");

  // What a save writes of a record, before its text (putText), or why it can't: {md, req, reason}.
  function requestOf(r, metadataFor, skipOf) {
    const md = metadataFor && r.sopUid ? metadataFor(r.sopUid) : null;
    const req = toRequestMeasurement(r, md);
    if (req && (!req.image || !req.image.rows || !req.image.columns) && isObj(r.imageFacts)) req.image = r.imageFacts;
    return { md, req, reason: req ? skipOf(req) : "mpr" };
  }

  /** The user's own measurements on images as a measurement report has them (src/core/objects/measurement-report.js): those with a value. */
  function reportedMeasurements(own, { metadataFor, skip } = {}) {
    const skipOf = gspsSkipFn(skip);
    const out = [];
    for (const r of own || []) {
      if (!isReported(r)) continue;
      const { md, req, reason } = requestOf(r, metadataFor, skipOf);
      if (reason) continue;
      putText(req, r, md);
      out.push(req);
    }
    return out;
  }
  const isReported = (r) => !!r && !r.readOnly && r.space !== "patient" && r.space !== "slide" && Measurements.isMeasurable(r.type) && !!Measurements.computeValues(r);

  /**
   * What a save of the user's own measurements writes: one SeriesPlan entry (gsps.js planMeasurementGsps) per image series
   * that differs from what is stored.
   *   own: store records (ownRecords()); storedOwn: storedOwnFrom(...), each may say keep: it stays, whatever is saved.
   *   opts: {metadataFor(sop)} (the image's metadata, for imageFacts; else a restored record's imageFacts), {skip} (the
   *   measurementGspsSkip rule; default DVObjects').
   * Series S is in `plan` when one of its GSPS-able records is unsaved (gsps null) or reads otherwise now than the text
   * saved for it (as far as that can be told: isCertain), or when the ids of S's stored GSPS differ
   * from its GSPS-able ids now (a delete), or when S is stored in objects of several saves: one is to replace them all. Its
   * entry: every GSPS-able record of S (with the text of putText), the stored SOPs of S to supersede, and their images (a tombstone's, when none is left). A record that can't have a GSPS (MPR, colour, unknown size ...) goes to
   * `unsavable` and never into `plan`. pending: the savable changes (unsaved records plus deleted ids; at least 1 per entry).
   * -> {plan, unsavable: [{id, reason}], pending}
   */
  function planSeriesSave(own, storedOwn, { metadataFor, skip } = {}) {
    const skipOf = gspsSkipFn(skip);
    const plan = {};
    const unsavable = [];
    const texts = new Map(); // textKey -> the texts saved for it
    for (const [key, text] of (storedOwn || []).flatMap((o) => (o && o.texts) || [])) texts.set(key, [...(texts.get(key) || []), plain(text)]);
    const current = new Map(); // series -> {measurements, ids, unsaved}
    for (const r of own || []) {
      if (!r || r.readOnly) continue;
      const { md, req, reason } = requestOf(r, metadataFor, skipOf);
      if (reason) {
        unsavable.push({ id: r.id, reason });
        continue;
      }
      if (!current.has(req.series)) current.set(req.series, { measurements: [], ids: new Set(), unsaved: 0, slide: false });
      const c = current.get(req.series);
      const was = texts.get(textKey(r.id, tokenOf(r)));
      if (!r.gsps || (was && req.label && !was.includes(plain(req.label)) && isCertain(r, md))) c.unsaved += 1;
      putText(req, r, md);
      c.measurements.push(req);
      c.ids.add(String(r.id));
      if (req.space === "slide") c.slide = true;
    }
    const stored = new Map(); // series -> {sops, ids, images}
    for (const o of storedOwn || []) {
      if (!o || !o.series) continue;
      if (!stored.has(o.series)) stored.set(o.series, { sops: [], saves: new Set(), ids: new Set(), images: [], imageSops: new Set(), slide: false });
      const st = stored.get(o.series);
      if (o.slide) st.slide = true;
      if (o.save && !o.keep) st.saves.add(o.save);
      if (o.sop && !o.keep && !st.sops.includes(o.sop)) st.sops.push(o.sop);
      for (const id of o.ids || []) st.ids.add(String(id));
      for (const i of o.images || []) {
        if (i && i.sop && !st.imageSops.has(i.sop)) {
          st.imageSops.add(i.sop);
          st.images.push(i);
        }
      }
    }
    let pending = 0;
    for (const series of new Set([...current.keys(), ...stored.keys()])) {
      const c = current.get(series) || { measurements: [], ids: new Set(), unsaved: 0 };
      const st = stored.get(series) || { sops: [], saves: new Set(), ids: new Set(), images: [] };
      const removed = [...st.ids].filter((id) => !c.ids.has(id)).length;
      const same = removed === 0 && c.ids.size === st.ids.size && st.saves.size < 2;
      if (!c.unsaved && same) continue;
      if (!c.measurements.length && !st.sops.length) continue;
      plan[series] = { measurements: c.measurements, supersedesSops: st.sops.slice(), emptyImages: st.images.slice(), ...(c.slide || st.slide ? { slide: true } : {}) };
      pending += Math.max(1, c.unsaved + removed);
    }
    return { plan, unsavable, pending };
  }

  // ---- browser ----------------------------------------------------------------------------------------------------

  let ctx = null;

  function sopIndex(metadata) {
    const index = new Map();
    for (const series of (metadata && metadata.series) || []) {
      for (const inst of series.instances || []) if (inst && inst.SOPInstanceUID) index.set(firstString(inst.SOPInstanceUID), inst);
    }
    return index;
  }

  function entryMetadata() {
    const entry = ctx && ctx.studyStore && typeof ctx.studyStore.getEntry === "function" ? ctx.studyStore.getEntry(ctx.studyUid) : null;
    return entry && entry.metadata ? entry.metadata : null;
  }

  function store() {
    return ctx && typeof ctx.studyStore.getMeasurementStore === "function" ? ctx.studyStore.getMeasurementStore() : null;
  }

  // Every saved measurement that has been on the page. It stays here when the user deletes or edits it: the object that has
  // it doesn't bring the old one back.
  const isReadBack = (of) => !!ctx && of.every(({ root, token }) => ctx.readBack.has(textKey(root, token)));

  function repaint() {
    const grid = ctx && ctx.grid;
    const before = ctx ? ctx.readBack.size : 0;
    for (const r of ctx ? studyRecords() : []) if (r.gsps) ctx.readBack.add(textKey(r.id, tokenOf(r)));
    const isMore = !!ctx && ctx.readBack.size > before;
    DV.eachPane(grid && grid.controllers, "the measurements", (c) => {
      if (isMore && typeof c.redrawPresentationStateAnnotations === "function") c.redrawPresentationStateAnnotations();
      if (typeof c._renderMeasurements === "function") c._renderMeasurements();
    });
  }

  // Without those of an extension (record.extension), which keeps them itself: they are in no draft and no save.
  const ownRecords = () => {
    const s = store();
    return s ? s.list({ studyUid: ctx.studyUid }).filter((r) => !r.readOnly && !r.extension) : [];
  };

  // Every record of the open study in the store, read-only ones (another user's, or not yet known as this user's) too.
  const studyRecords = () => {
    const s = store();
    return s ? s.list({ studyUid: ctx.studyUid }) : [];
  };

  // The user became known (`me`, lower-case): read-only records hydrated as another user's that are `me`'s become editable
  // again, silently (no change event: nothing changed but whose they are), their gsps kept. -> the GSPS SOPs they are in.
  function claimOwn(me) {
    const s = store();
    const who = String(me || "").toLowerCase();
    if (!s || !who) return [];
    const sops = new Set();
    let claimed = 0;
    for (const r of s.list({ studyUid: ctx.studyUid })) {
      if (!r.readOnly || String(r.owner || "").toLowerCase() !== who) continue;
      s.update(r.id, { readOnly: false }, { silent: true });
      if (r.gsps) sops.add(r.gsps);
      claimed++;
    }
    if (claimed) repaint();
    return [...sops];
  }

  // The user is no longer `old` (lower-case): the records that were `old`'s (hydrated as theirs, or saved by them in this session)
  // become read-only under that name, so they are never saved again as the next user's. Records not yet saved stay with
  // whoever is at the keyboard, except those in `ids` (a restored draft's records, which are `old`'s). No change event.
  function releaseOwn(old, ids) {
    const s = store();
    const who = String(old || "").toLowerCase();
    if (!s || !who) return 0;
    const also = new Set((ids || []).map(String));
    let released = 0;
    for (const r of s.list({ studyUid: ctx.studyUid })) {
      if (r.readOnly) continue;
      const owner = String(r.owner || "").toLowerCase();
      if (owner !== who && !(r.gsps && !owner) && !also.has(String(r.id))) continue;
      s.update(r.id, { readOnly: true, owner: who }, { silent: true });
      released++;
    }
    if (released) repaint();
    return released;
  }

  function workspaceRecords() {
    noteUnits(entryMetadata());
    const index = sopIndex(entryMetadata());
    const out = [];
    for (const r of ownRecords()) {
      const w = toWorkspaceRecord(r, r.sopUid ? index.get(r.sopUid) : null);
      if (w) out.push(w);
    }
    return out;
  }

  // The working set's list replaces this user's records (restore, merge, a discard after a final sign); no change event.
  function applyRecords(list) {
    const s = store();
    if (!s) return;
    const index = sopIndex(entryMetadata());
    const wanted = new Set((list || []).map((m) => m && m.id));
    for (const r of ownRecords()) if (!wanted.has(r.id)) s.remove(r.id, { silent: true });
    for (const m of list || []) {
      const there = s.get(m.id);
      const record = recordFromWorkspace(m, ctx.studyUid, { metadataFor: (sop) => index.get(sop) || null });
      if (there && (there.readOnly || Versions.markToken(m) === tokenOf(there))) {
        // The draft knows what the text was made from, an object of an earlier version doesn't.
        if (record && record.told && record.told.made && there.told && there.told.text === record.told.text && !there.told.made) there.told = record.told;
        continue;
      }
      if (record && there) s.update(m.id, record, { silent: true });
      else if (record) s.add(record);
    }
    repaint();
  }

  // What the user deleted since it was last asked: Map id -> the record.
  function takeRemoved() {
    const out = (ctx && ctx.removed) || new Map();
    if (ctx) ctx.removed = new Map();
    return out;
  }

  // Own records as the study, or another window's draft, has them now: changes: Map id -> what is other in it, or null:
  // it goes; more: records to add. No change event.
  function replaceOwn(changes, more = []) {
    const s = store();
    if (!s || (!changes.size && !more.length)) return;
    for (const r of ownRecords()) {
      if (!changes.has(r.id)) continue;
      if (changes.get(r.id)) s.update(r.id, changes.get(r.id), { silent: true });
      else s.remove(r.id, { silent: true });
    }
    ctx.restoring = true;
    try {
      for (const r of more) s.add(r);
    } finally {
      ctx.restoring = false;
    }
    repaint();
  }

  // The server's answer: which record is in which GSPS (an edited or deleted one is in none).
  // `owner` (lower-case user key), when given, is stamped on every record now in a GSPS: whose it is outlives a later edit.
  // told (toldIn), when given: what was written of them.
  function applyStored(map, owner, told = new Map()) {
    const s = store();
    if (!s) return;
    const who = String(owner || "").toLowerCase();
    for (const r of ownRecords()) {
      const sop = (map && map[r.id]) || null;
      if ((r.gsps || null) !== sop) s.update(r.id, { gsps: sop }, { silent: true });
      if (sop && who && r.owner !== who) s.update(r.id, { owner: who }, { silent: true });
      if (sop && told.has(r.id) && told.get(r.id).of === tokenOf(r)) s.update(r.id, { told: told.get(r.id) }, { silent: true });
    }
    repaint();
  }

  // `me`'s stored measurements of the open study (storedLineage); more, notes: as there.
  function ownStored(metadata, me, { more, notes } = {}) {
    noteUnits(metadata);
    const index = sopIndex(metadata);
    return storedLineage(metadata, String(me || "").toLowerCase(), {
      more,
      notes,
      studyUid: ctx.studyUid,
      metadataFor: (sop) => index.get(sop) || null,
    });
  }

  // Other people's measurements as the study has them now: what has been replaced since they were shown leaves the
  // view. -> whether anything changed
  function showOthers(s, metadata, me) {
    const index = sopIndex(metadata);
    const listed = new Set(storedObjects(metadata).map((o) => o.sop));
    const owners = new Set(storedObjects(metadata).map((o) => o.owner).filter((owner) => !me || owner !== me));
    let changed = false;
    for (const owner of owners) {
      const { heads } = storedLineage(metadata, owner, {
        studyUid: ctx.studyUid,
        metadataFor: (sop) => index.get(sop) || null,
      });
      const there = studyRecords().filter((r) => r.readOnly && r.gsps && String(r.owner || "").toLowerCase() === owner);
      const left = [];
      for (const v of heads) {
        const r = there.find((x) => Versions.rootOf(x.id) === v.root && tokenOf(x) === tokenOf(v.record));
        if (!r) {
          left.push(v);
          continue;
        }
        there.splice(there.indexOf(r), 1);
        if (!v.sops.includes(r.gsps)) s.update(r.id, { gsps: v.sops[0] }, { silent: true });
      }
      for (const r of there) {
        if (!listed.has(r.gsps)) continue;
        s.remove(r.id, { silent: true });
        changed = true;
      }
      for (const v of withIds(left, (id) => !!s.get(id))) {
        if (!v.record.versionOf && heads.some((x) => x !== v && x.root === v.root) && v.record.id !== v.root)
          v.record.versionOf = v.root;
        ctx.restoring = true;
        s.add({ ...v.record, readOnly: true });
        ctx.restoring = false;
        changed = true;
      }
    }
    return changed;
  }

  // Other people's stored measurements of this study, once the viewer's own load of it is done. me (lower-case user;
  // "": nobody is known yet, and all are another's); onDone() (the records are in the store).
  function hydrate({ me = "", onDone } = {}, tries = 0) {
    if (!ctx) return;
    const entry = ctx.studyStore.getEntry(ctx.studyUid);
    if (!entry || !entry.loadPromise) {
      if (tries < 30) ctx.hydrateTimer = window.setTimeout(() => hydrate({ me, onDone }, tries + 1), 1000);
      return;
    }
    const mine = ctx;
    Promise.resolve(entry.loadPromise)
      .then((loaded) => {
        const s = store();
        if (ctx !== mine || !s) return; // closed meanwhile
        if (showOthers(s, (loaded && loaded.metadata) || entry.metadata, String(me || "").toLowerCase())) repaint();
        if (typeof onDone === "function") onDone();
      })
      .catch((error) => {
        if (typeof console !== "undefined") console.warn("[measurements] the study's could not be read:", error);
      });
  }

  // source: the StudySource, whose contentOf says which content an image has.
  function init({ studyUid, grid, studyStore, source } = {}) {
    if (ctx || !studyUid || !studyStore || !Measurements) return !!ctx;
    ctx = { studyUid, grid, studyStore, source, restoring: false, removed: new Map(), readBack: new Set(), units: new Map(), contents: new Map() };
    noteUnits(entryMetadata());
    const s = store();
    if (s) {
      s.on((event, record) => {
        if (!ctx || ctx.restoring || !record || record.readOnly || record.extension || record.studyUid !== ctx.studyUid) return;
        // An edit makes a stored record unsaved again (its GSPS no longer shows it as it is).
        if (event === "update" && record.gsps) record.gsps = null;
        if (event === "remove") ctx.removed.set(record.id, record);
        else ctx.removed.delete(record.id);
        // The save hook (src/viewer/hooks.js): study-save.js keeps the draft from it.
        if (typeof DVHooks !== "undefined" && typeof DVHooks.call === "function") DVHooks.call("onMeasurementsChanged", workspaceRecords()); // eslint-disable-line no-undef
      });
    }
    return true;
  }

  // The viewer closes: the study store goes, and its measurement store with the listener above.
  function close() {
    ctx = null;
  }

  return {
    CONTENT_LABEL,
    CONTENT_LABELS,
    imageFacts,
    toRequestMeasurement,
    toWorkspaceRecord,
    recordFromWorkspace,
    recordsFromMetadata,
    storedOwnFrom,
    planSeriesSave,
    reportedMeasurements,
    isReported,
    sopIndex,
    init,
    close,
    ownRecords: () => (ctx ? ownRecords() : []),
    studyRecords: () => (ctx ? studyRecords() : []),
    claimOwn,
    releaseOwn,
    workspaceRecords,
    applyRecords,
    applyStored,
    toldIn,
    contentReplaced,
    replaceOwn,
    takeRemoved,
    ownStored,
    withIds,
    tokenOf,
    forget: (metadata) => isObj(metadata) && read.delete(metadata),
    hydrate,
    savedIn,
    ofWhich,
    isReadBack,
    rootOf: (id) => Versions.rootOf(id),
    // fn() after any change of the store, its numbers too (they come when an image is drawn). -> ends it
    onAny: (fn) => (store() ? store().onAny(fn) : () => {}),
    isActive: () => !!ctx,
  };
});
