/**
 * Measurements as working copies and as GSPS (part 2, plan task R3-02; docs/diagnostic-reporting.md 10.2, 11.3,
 * section 22). Every change of the user's own records is handed to the save hook,
 * DVHooks.onMeasurementsChanged(records) (src/viewer/hooks.js; study-save.js listens to keep the draft, and a host may too),
 * as the working-set records workspaceRecords returns. Stored as one Grayscale Softcopy Presentation State per image series
 * (src/viewer/study-save.js, through the sink). MPR records stay working copies (a GSPS cannot point at a reformatted plane).
 *
 *   - record.gsps: the GSPS SOP Instance UID the record is stored in, set from the server's answer (report references point
 *     at it, measurement.gsps); an edit clears it and the record is unsaved again.
 *   - Stored measurements of the study: measurement presentation states the viewer's metadata lists (ContentLabel
 *     DV_MEASURE; the record JSON is the creator's private element
 *     (0099,xx10), found through src/viewer/private-tags.js): all of a person's for a series that no object of theirs replaces
 *     (study-store.js supersededSopUids), together, as two computers may have saved without knowing of each other. One measurement
 *     that is in two of them with different contents is there as two versions (record.versionOf). Another user's are shown read-only (record.readOnly, record.owner); the user's own
 *     come from the working set, so a delete is not brought back; own objects the working set does not know (saved before there
 *     were working sets) are adopted once. The PR thumbnail itself shows the graphics through the regular presentation state
 *     renderer; in that view the overlay hides the records it already shows.
 *
 * Global `DVMeasurementSave` (classic script, after measurements.js; utils.js hasPerm in the browser):
 *   DVMeasurementSave.init({studyUid, grid, studyStore}) | ownRecords | studyRecords | claimOwn(me) | releaseOwn(old) | workspaceRecords
 *   | applyRecords(list) | applyStored({id: sop}) | replaceOwn(Map id -> record | null) | takeRemoved() |
 *   storedRecords(metadata, me, knows) | hydrate({me, knownSops, keepOwn, onAdopt})
 * The save itself is src/viewer/study-save.js (DVStudySave): it plans with planSeriesSave, builds the GSPS, stores them
 * through the sink and calls applyStored / hydrate.
 * Pure helpers (node tests, test/objects-gsps.test.js, test/study-save.test.js): imageFacts, toRequestMeasurement,
 * toWorkspaceRecord, recordFromWorkspace, recordsFromMetadata, storedOwnFrom, planSeriesSave, sopIndex, contentOf.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./measurements"), require("./study-store").supersededSopUids, require("./private-tags"), require("./record-versions"));
  else root.DVMeasurementSave = factory(root.DVMeasurements, root.DV.supersededSopUids, root.DVPrivateTags, root.DVRecordVersions);
})(typeof globalThis !== "undefined" ? globalThis : this, function (Measurements, supersededSopUids, PrivateTags, Versions) {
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

  // One store record -> the request's measurement (the GSPS annotations request), or null for an MPR record.
  function toRequestMeasurement(record, md) {
    // A slide's measurements (space "slide") stay in the viewer: nothing of them is saved, drafted or reported.
    if (!record || record.space === "patient" || record.space === "slide" || !record.sopUid || !record.seriesUid) return null;
    const out = { id: record.id, type: record.type, series: record.seriesUid, sop: record.sopUid };
    if (record.sopClass) out.sopClass = record.sopClass;
    const frameCount = int(record.frameCount);
    const frameIndex = int(record.frameIndex) || 0;
    if ((frameCount && frameCount > 1) || frameIndex > 0) out.frame = frameIndex + 1;
    if (frameCount && frameCount >= 1) out.frameCount = frameCount;
    out.points = (record.points || []).map((p) => [r3(p[0]), r3(p[1])]);
    if (record.type !== "text" && record.type !== "arrow" && Measurements) {
      const label = Measurements.describe(record).short;
      if (label) out.label = label.slice(0, 128);
    }
    if (record.text) out.text = String(record.text).slice(0, 256);
    if (record.versionOf) out.versionOf = record.versionOf;
    const cal = record.cal;
    if (cal && cal.colMm > 0 && cal.rowMm > 0) {
      out.cal = { calibrated: !!cal.calibrated, colMm: cal.colMm, rowMm: cal.rowMm };
      if (cal.source) out.cal.source = String(cal.source).slice(0, 64);
      if (cal.detector) out.cal.detector = true;
    }
    const inst = int(record.instanceNumber);
    if (inst !== undefined) out.instanceNumber = inst;
    const ser = int(record.seriesNumber);
    if (ser !== undefined) out.seriesNumber = ser;
    if (record.modality) out.modality = String(record.modality).slice(0, 16);
    out.image = imageFacts(md, record);
    return out;
  }

  // One store record -> what the working set keeps (the save hook's record): the GSPS request's fields plus what restores it.
  function toWorkspaceRecord(record, md) {
    if (!record || record.space === "slide") return null;
    if (record.space === "patient") {
      const out = { ...(record.versionOf ? { versionOf: record.versionOf } : {}), id: record.id, type: record.type, space: "patient", points: (record.points || []).map((p) => [p[0], p[1], p[2]]), plane: record.plane || undefined };
      if (record.seriesUid) out.series = record.seriesUid;
      if (record.text) out.text = String(record.text).slice(0, 256);
      const ser = int(record.seriesNumber);
      if (ser !== undefined) out.seriesNumber = ser;
      if (record.modality) out.modality = String(record.modality).slice(0, 16);
      if (record.view && JSON.stringify(record.view).length <= MAX_VIEW_JSON) out.view = record.view;
      if (record.createdAt) out.createdAt = record.createdAt;
      return out;
    }
    const out = toRequestMeasurement(record, md);
    if (!out) return null;
    // Before the study's metadata is in, a restored record still has the facts it was saved with.
    if (!out.image || !out.image.rows || !out.image.columns) out.image = record.imageFacts || undefined;
    if (!out.image) delete out.image;
    if (record.view && JSON.stringify(record.view).length <= MAX_VIEW_JSON) out.view = record.view;
    if (record.createdAt) out.createdAt = record.createdAt;
    return out;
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
      space: "image",
      points: m.points.map((p) => [Number(p[0]), Number(p[1])]),
      text: m.text || "",
      view: m.view || null,
      ...blankDerived(),
      sopUid: m.sop,
      sopClass: m.sopClass,
      frameIndex,
      frameCount: m.frameCount || 1,
      instanceNumber: m.instanceNumber,
      gsps: gsps || null,
    };
    if (m.createdAt) record.createdAt = m.createdAt;
    if (typeof m.versionOf === "string" && m.versionOf) record.versionOf = m.versionOf;
    record.cal = isObj(m.cal) && m.cal.colMm > 0 && m.cal.rowMm > 0
      ? { calibrated: !!m.cal.calibrated, colMm: m.cal.colMm, rowMm: m.cal.rowMm, source: m.cal.source || "saved", ...(m.cal.detector ? { detector: true } : {}) }
      : Measurements.resolveCalibration(metadataFor ? metadataFor(m.sop) : null, { frameIndex, points: record.points });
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
      text: m.text || "",
      view: m.view || null,
      ...blankDerived(),
      ...(m.createdAt ? { createdAt: m.createdAt } : {}),
      ...(typeof m.versionOf === "string" && m.versionOf ? { versionOf: m.versionOf } : {}),
    };
  }

  // What makes two records the same measurement drawn the same way.
  const contentOf = (r) => JSON.stringify([r.type, r.points, r.text || "", r.sopUid, r.seriesUid, r.frameIndex || 0, r.cal, r.space]);

  function parseStored(inst) {
    if (!isObj(inst) || !CONTENT_LABELS.includes(firstString(inst.ContentLabel))) return null;
    const text = PrivateTags.privateText(inst, PrivateTags.ELEMENT_RECORDS);
    if (typeof text !== "string") return null;
    try {
      const json = JSON.parse(text);
      return json && json.v === 1 && Array.isArray(json.measurements) && typeof json.series === "string" ? json : null;
    } catch (err) {
      return null;
    }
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

  // The stored measurement objects of the study: [{sop, owner, savedAt, hidden (an object of the same person replaced it), json}].
  function storedObjects(metadata) {
    const hidden = supersededSopUids ? supersededSopUids(metadata) : new Set();
    const out = [];
    for (const series of (metadata && metadata.series) || []) {
      for (const inst of series.instances || []) {
        const json = parseStored(inst);
        const sop = firstString(inst && inst.SOPInstanceUID);
        if (json) out.push({ sop, owner: String(json.by || "").toLowerCase(), savedAt: String(json.savedAt || ""), hidden: hidden.has(sop), json });
      }
    }
    return out;
  }

  const drawable = (m) => isObj(m) && !!Measurements && !!Measurements.TOOLS[m.type] && Array.isArray(m.points);

  // Every measurement of the objects that nothing of the same person's replaces, as [{record, sops: the objects it is in}]. One id in
  // several of them with the same content is one; with other contents, each is there: one has the id, the others an id made of it
  // and their object (Versions.versionId), and `versionOf`. Which one has the id: what the viewer has shown keeps its own (has(id) ->
  // the record there, knows(sop)), then the newest.
  function storedVersions(metadata, studyUid, { metadataFor, has = () => null, knows = () => false, me = "" } = {}) {
    const byOwner = new Map(); // owner -> Map(id -> [{record, sops, savedAt}])
    for (const o of storedObjects(metadata)) {
      if (o.hidden) continue;
      if (!byOwner.has(o.owner)) byOwner.set(o.owner, new Map());
      const ids = byOwner.get(o.owner);
      for (const m of o.json.measurements) {
        if (!drawable(m)) continue;
        const record = { ...imageRecord(m, studyUid, { gsps: o.sop, metadataFor }), owner: o.owner };
        if (!ids.has(m.id)) ids.set(m.id, []);
        const same = ids.get(m.id).find((v) => contentOf(v.record) === contentOf(record));
        if (!same) ids.get(m.id).push({ record, sops: [o.sop], savedAt: o.savedAt });
        else {
          same.sops.push(o.sop);
          if (o.savedAt > same.savedAt) same.savedAt = o.savedAt;
        }
      }
    }
    const out = [];
    const used = new Map(); // id -> the content that has it
    for (const owner of [...byOwner.keys()].sort((a, b) => (b === me) - (a === me))) {
      for (const [id, list] of byOwner.get(owner)) {
        const there = has(id);
        const rank = (v) => {
          if (there && v.sops.includes(there.gsps)) return 3;
          if (v.sops.some((sop) => has(Versions.versionId(id, sop)))) return 0;
          return v.sops.some(knows) ? 2 : 1;
        };
        const order = list.slice().sort((a, b) => rank(b) - rank(a) || (b.savedAt > a.savedAt ? 1 : b.savedAt < a.savedAt ? -1 : 0));
        for (const v of order) {
          if (there && v.sops.includes(there.gsps)) v.record.gsps = there.gsps;
          const taken = v !== order[0] || (used.has(id) && used.get(id) !== contentOf(v.record));
          if (!taken && used.has(id)) continue; // another person's, and the same
          if (taken) {
            const sop = v.sops.find((x) => has(Versions.versionId(id, x))) || v.sops.slice().sort()[0];
            v.record = { ...v.record, id: Versions.versionId(id, sop), gsps: sop };
            if (v !== order[0]) v.record.versionOf = v.record.versionOf || id;
          }
          used.set(v.record.id, contentOf(v.record));
          out.push(v);
        }
      }
    }
    return out;
  }

  /**
   * The study metadata ({series: [{instances: [...]}]}) -> store records of every save in force: all objects of a person that no
   * object of theirs supersedes. record.owner is the user who saved it. One measurement with two contents is there twice, with
   * record.versionOf on the second. metadataFor(sop) gives an image's metadata (calibration when the record did not keep it).
   */
  const recordsFromMetadata = (metadata, studyUid, opts) => storedVersions(metadata, studyUid, opts).map((v) => v.record);

  // The GSPS skip rule (src/core/objects/gsps.js measurementGspsSkip, an ES module: DVObjects in the page).
  function gspsSkipFn(given) {
    if (typeof given === "function") return given;
    const objects = typeof globalThis !== "undefined" ? globalThis.DVObjects : null;
    if (objects && typeof objects.measurementGspsSkip === "function") return objects.measurementGspsSkip;
    throw new Error("DVObjects.measurementGspsSkip is not loaded");
  }

  /**
   * The user's own stored measurement GSPS (DVObjects.ownInForce(metadata, user, "gsps:")) -> planSeriesSave's storedOwn:
   * [{sop, save, series, ids, images}]. save: the save it was written in; series: the image series; ids: the record ids it
   * keeps; images: the images its records are on (exactly what it references), as EmptyImage {sop, sopClass, image} with image = imageFacts of metadataFor(sop): what a tombstone over it references.
   */
  function storedOwnFrom(latest, { metadataFor } = {}) {
    const out = [];
    for (const o of latest || []) {
      if (!o || !o.sop) continue;
      const rec = isObj(o.records) ? o.records : {};
      const list = Array.isArray(rec.measurements) ? rec.measurements.filter(isObj) : [];
      const series = typeof rec.series === "string" && rec.series ? rec.series : String(o.set || "").replace(/^gsps:/, "");
      const images = [];
      const seen = new Set();
      for (const m of list) {
        if (!m.sop || seen.has(m.sop)) continue;
        seen.add(m.sop);
        images.push({ sop: m.sop, sopClass: m.sopClass, image: imageFacts(metadataFor ? metadataFor(m.sop) : null, null) });
      }
      out.push({ sop: o.sop, save: typeof rec.saveId === "string" && rec.saveId ? rec.saveId : o.sop, series, ids: list.map((m) => String(m.id)), images });
    }
    return out;
  }

  /**
   * What a save of the user's own measurements writes: one SeriesPlan entry (gsps.js planMeasurementGsps) per image series
   * that differs from what is stored.
   *   own: store records (ownRecords()); storedOwn: storedOwnFrom(ownInForce(...)).
   *   opts: {metadataFor(sop)} (the image's metadata, for imageFacts; else a restored record's imageFacts), {skip} (the
   *   measurementGspsSkip rule; default DVObjects').
   * Series S is in `plan` when one of its GSPS-able records is unsaved (gsps null), or when the ids of S's stored GSPS differ
   * from its GSPS-able ids now (a delete), or when S is stored in objects of several saves: one is to replace them all. Its
   * entry: every GSPS-able record of S, the stored SOPs of S to supersede, and their images (a tombstone's, when none is left). A record that can't have a GSPS (MPR, colour, unknown size ...) goes to
   * `unsavable` and never into `plan`. pending: the savable changes (unsaved records plus deleted ids; at least 1 per entry).
   * -> {plan, unsavable: [{id, reason}], pending}
   */
  function planSeriesSave(own, storedOwn, { metadataFor, skip } = {}) {
    const skipOf = gspsSkipFn(skip);
    const plan = {};
    const unsavable = [];
    const current = new Map(); // series -> {measurements, ids, unsaved}
    for (const r of own || []) {
      if (!r || r.readOnly) continue;
      const req = toRequestMeasurement(r, metadataFor && r.sopUid ? metadataFor(r.sopUid) : null);
      if (req && (!req.image || !req.image.rows || !req.image.columns) && isObj(r.imageFacts)) req.image = r.imageFacts;
      const reason = req ? skipOf(req) : "mpr";
      if (reason) {
        unsavable.push({ id: r.id, reason });
        continue;
      }
      if (!current.has(req.series)) current.set(req.series, { measurements: [], ids: new Set(), unsaved: 0 });
      const c = current.get(req.series);
      c.measurements.push(req);
      c.ids.add(String(r.id));
      if (!r.gsps) c.unsaved += 1;
    }
    const stored = new Map(); // series -> {sops, ids, images}
    for (const o of storedOwn || []) {
      if (!o || !o.series) continue;
      if (!stored.has(o.series)) stored.set(o.series, { sops: [], saves: new Set(), ids: new Set(), images: [], imageSops: new Set() });
      const st = stored.get(o.series);
      if (o.save) st.saves.add(o.save);
      if (o.sop && !st.sops.includes(o.sop)) st.sops.push(o.sop);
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
      plan[series] = { measurements: c.measurements, supersedesSops: st.sops.slice(), emptyImages: st.images.slice() };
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

  function repaint() {
    const grid = ctx && ctx.grid;
    for (const c of (grid && grid.controllers) || []) {
      if (c && typeof c._renderMeasurements === "function") c._renderMeasurements();
    }
  }

  const ownRecords = () => {
    const s = store();
    return s ? s.list({ studyUid: ctx.studyUid }).filter((r) => !r.readOnly && r.space !== "slide") : [];
  };

  // Every record of the open study in the store, read-only ones (another user's, or not yet known as this user's) too.
  const studyRecords = () => {
    const s = store();
    return s ? s.list({ studyUid: ctx.studyUid }).filter((r) => r.space !== "slide") : [];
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
      if (s.get(m.id)) continue;
      const record = recordFromWorkspace(m, ctx.studyUid, { metadataFor: (sop) => index.get(sop) || null });
      if (record) s.add(record);
    }
    repaint();
  }

  // What the user deleted since it was last asked: Map id -> {was: the object it was stored in, or null}.
  function takeRemoved() {
    const out = (ctx && ctx.removed) || new Map();
    if (ctx) ctx.removed = new Map();
    return out;
  }

  // Own records as the study has them now: Map id -> what is other in it (recordsFromMetadata's), or null: it goes. No change event.
  function replaceOwn(changes) {
    const s = store();
    if (!s || !changes.size) return;
    for (const r of ownRecords()) {
      if (!changes.has(r.id)) continue;
      if (changes.get(r.id)) s.update(r.id, changes.get(r.id), { silent: true });
      else s.remove(r.id, { silent: true });
    }
    repaint();
  }

  // The server's answer: which record is in which GSPS (an edited or deleted one is in none).
  // `owner` (lower-case user key), when given, is stamped on every record now in a GSPS: whose it is outlives a later edit.
  function applyStored(map, owner) {
    const s = store();
    if (!s) return;
    const who = String(owner || "").toLowerCase();
    for (const r of ownRecords()) {
      const sop = (map && map[r.id]) || null;
      if ((r.gsps || null) !== sop) s.update(r.id, { gsps: sop }, { silent: true });
      if (sop && who && r.owner !== who) s.update(r.id, { owner: who }, { silent: true });
    }
    repaint();
  }

  // storedVersions of the open study, the records that are on the page keeping their ids. knows(sop): shown before.
  function storedRecords(metadata, me, knows, index = sopIndex(metadata)) {
    const s = store();
    return storedVersions(metadata, ctx.studyUid, { me, knows, has: (id) => (s ? s.get(id) : null), metadataFor: (sop) => index.get(sop) || null });
  }

  // What the working set was made from says of each measurement: id -> Set of contents. That is `me`'s objects that it knows, but
  // for those that another one it knows replaced.
  function knownContents(metadata, me, known, index) {
    const own = storedObjects(metadata).filter((o) => o.owner === me && known.has(o.sop));
    const older = new Set();
    for (const sop of known) {
      const marker = index.has(sop) ? markerOf(index.get(sop)) : null;
      for (const old of marker && Array.isArray(marker.supersedes) ? marker.supersedes : []) older.add(old);
    }
    const out = new Map();
    for (const o of own) {
      if (older.has(o.sop)) continue;
      for (const m of o.json.measurements) {
        if (!drawable(m)) continue;
        if (!out.has(m.id)) out.set(m.id, new Set());
        out.get(m.id).add(contentOf(imageRecord(m, ctx.studyUid, { metadataFor: (sop) => index.get(sop) || null })));
      }
    }
    return out;
  }

  // Other people's measurements of objects that have been replaced since they were shown leave the view; the new object's come in.
  function dropReplaced(s, metadata) {
    const hidden = new Set(storedObjects(metadata).filter((o) => o.hidden).map((o) => o.sop));
    const gone = studyRecords().filter((r) => r.readOnly && r.gsps && hidden.has(r.gsps));
    for (const r of gone) s.remove(r.id, { silent: true });
    return gone.length;
  }

  // The stored measurements of this study once the viewer's own load of it is done. opts: me (lowercase user), knownSops (what
  // the working set knows), keepOwn (this user has a working set), onAdopt([{series, sop, ids}]), onDone() (the records are in the store).
  function hydrate(opts = {}, tries = 0) {
    if (!ctx) return;
    const entry = ctx.studyStore.getEntry(ctx.studyUid);
    if (!entry || !entry.loadPromise) {
      if (tries < 30) ctx.hydrateTimer = window.setTimeout(() => hydrate(opts, tries + 1), 1000);
      return;
    }
    const mine = ctx;
    Promise.resolve(entry.loadPromise)
      .then((loaded) => {
        const s = store();
        if (ctx !== mine || !s) return; // closed meanwhile
        const metadata = (loaded && loaded.metadata) || entry.metadata;
        const index = sopIndex(metadata);
        const me = String(opts.me || "").toLowerCase();
        const known = new Set(opts.knownSops || []);
        let added = dropReplaced(s, metadata);
        const found = storedRecords(metadata, me, (sop) => known.has(sop), index);
        const adopt = new Map(); // sop -> {series, sop, ids}
        let seen = null;
        for (const { record, sops } of found) {
          let r = record;
          const own = !!me && r.owner === me;
          if (own && sops.some((sop) => known.has(sop))) continue; // the working set decides: it may have been deleted
          const have = s.get(r.id);
          if (own && !(have && have.gsps)) {
            // Changed or deleted here, and saved elsewhere as it was before: what was done here counts.
            seen = seen || knownContents(metadata, me, known, index);
            const had = seen.get(r.id);
            if (had && had.has(contentOf(r))) continue;
          }
          if (have) {
            // The reader's own has been changed, or comes from an object that isn't in the study: both.
            if (!own || have.readOnly || sops.includes(have.gsps) || contentOf(have) === contentOf(r)) continue;
            r = { ...r, id: Versions.versionId(r.id, r.gsps), versionOf: r.versionOf || r.id };
            if (s.get(r.id)) continue;
          }
          const root = r.versionOf ? s.get(r.versionOf) : null;
          if (own && root && contentOf(root) === contentOf(r)) continue;
          if (own && opts.keepOwn) {
            if (!adopt.has(r.gsps)) adopt.set(r.gsps, { series: r.seriesUid, sop: r.gsps, ids: [] });
            adopt.get(r.gsps).ids.push(r.id);
          }
          ctx.restoring = true;
          s.add(own ? r : { ...r, readOnly: true });
          ctx.restoring = false;
          added++;
        }
        if (added) repaint();
        if (adopt.size && opts.onAdopt) opts.onAdopt([...adopt.values()]);
        if (typeof opts.onDone === "function") opts.onDone();
      })
      .catch(() => {});
  }

  function init({ studyUid, grid, studyStore } = {}) {
    if (ctx || !studyUid || !studyStore || !Measurements) return !!ctx;
    ctx = { studyUid, grid, studyStore, restoring: false, removed: new Map() };
    const s = store();
    if (s) {
      s.on((event, record) => {
        if (!ctx || ctx.restoring || !record || record.readOnly || record.space === "slide" || record.studyUid !== ctx.studyUid) return;
        // An edit makes a stored record unsaved again (its GSPS no longer shows it as it is); `was`: what it was made from.
        if (event === "update" && record.gsps) {
          record.was = record.gsps;
          record.gsps = null;
        }
        if (event === "remove") ctx.removed.set(record.id, { was: record.gsps || record.was || null });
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
    replaceOwn,
    takeRemoved,
    storedRecords: (metadata, me, knows) => (ctx ? storedRecords(metadata, String(me || "").toLowerCase(), knows) : []),
    contentOf,
    hydrate,
    isActive: () => !!ctx,
  };
});
