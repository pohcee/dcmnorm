/**
 * PaneRegistration - fills the frame
 * graph (frame-registry.js) that PaneLinkController links panes through, and shows each pane's registration state in
 * its HUD. Owned by PaneLinkController as `registration`; one per ViewportGrid.
 *
 * Where a transform between two frames of reference comes from, strongest first (FR_SOURCE_RANK):
 *   1. a DICOM Spatial Registration object in one of the open studies (read from the study metadata);
 *   2. a stored registration for the frame pair (this.api: this page's memory, frCreateMemoryRegistrationStore, or a
 *      host's store, with who made it and how): a manual adjustment, an accepted rigid result, an explicit capture;
 *   3. the automatic registration: the source's `studies.register` mode "estimate" (CT/MR/PT and cross-modality), used when its
 *      confidence is at least FR_AUTO_MIN_CONFIDENCE. A quick estimate of the shift alone can be 150-200 mm wrong where the two
 *      fields overlap in part, so whoever answers has to confirm it by a rigid registration and to keep one that isn't
 *      confirmed under that limit: for local files src/core/decode/registration-match.js does, a host's own source has to do
 *      the same (study-source.js `register`). Nothing here checks it again.
 *      It runs only when the two studies are provably of one patient (_samePatient). Otherwise nothing runs
 *      by itself, and every line of the pair says "patient not confirmed", also after the reader's own Rigid or Adjust.
 *      When the patient (its ID, issuer or birth date in either study) or the side is corrected while it runs or afterwards, the run
 *      is cancelled and its edge dropped (_dropUnproven), and so is a finished one when an image of either series comes, goes or
 *      is replaced (_contentOf): it is run again. What the reader accepted or saved stays. A rigid preview stays after a
 *      correction too, but says it, and Enter no longer accepts it (_previewConcern); one whose images changed goes
 *      (_dropStalePreview).
 *      Two series whose files state different sides of the body (plgSideRelation) are never sent: "Not aligned · other
 *      side". The edge is one for all the series of two frames, so it keeps which two series it was found on and the part
 *      that both show (quality.checked): the HUD says when a pane's image is outside that.
 *   4. capture on link: the two panes' current slice centres taken as the same anatomy - the fallback when the
 *      source finds no registration. It is UNCONFIRMED (quality.unconfirmed): often two unrelated levels (both panes on
 *      image 1), so the HUD says "Not aligned · click to align", the status bar says how, it is never a rigid seed and
 *      never stored. Aligning it is Adjust (scrolling the prior alone to the current's anatomy, Enter), or Re-sync here
 *      when the panes already show the same anatomy.
 * Only 2 and the reader's explicit actions are written back (PUT): a capture the reader asked for ("Re-sync here"), a
 * manual adjustment (Enter), an accepted rigid result. The automatic estimate and the fallback capture are not stored.
 *
 * One interaction at a time: an adjustment, a rigid preview, or a rigid run waiting for its result. Starting any
 * other action ends it first (an adjustment is cancelled, a preview rejected, a pending run's result ignored), except
 * Match plane, which keeps a preview (it is how a reader checks one) but ends an adjustment. The HUD shows the one that
 * is active, and Enter/Esc act on exactly that. A "poor" rigid result is a preview Enter does not accept: it says it is
 * not recommended, Esc rejects it, and only the menu's "Accept anyway" keeps it. Where nothing says that the two series are of
 * one side, the line, the menu and the accepted registration say so (the result's sideNote).
 *
 * Reader actions (the pane's Registration menu: right-click > Registration, or a click on the HUD line):
 *   capture     Re-sync here: the panes' current positions correspond (stored).
 *   adjust      Adjust mode: this pane's scroll moves only the offset along the reference plane's normal, the arrow keys
 *               move it in plane (Left/Right along the rows, Shift+Up/Down along the columns, Shift = 5 mm); the other
 *               panes and lines follow live. Enter keeps (stored as manual), Esc puts back what was there.
 *   auto        Run the automatic estimate again (replaces an automatic or captured edge).
 *   rigid       Rigid 6-DOF registration (`studies.register` mode "rigid", dcmnorm NCC same-modality / Mattes MI
 *               cross-modality, from several starts: the current transform when it is a confirmed one, never an
 *               unconfirmed capture, plus dcmnorm's own). The result is shown as a preview with its quality; Enter or
 *               "Accept" keeps a good or fair one (stored as rigid), Esc or "Reject" puts back the previous transform.
 *   match-plane MPR on this pane through the reference pane's plane mapped into this frame: the same oblique
 *               anatomy, rotation included.
 *   reset       Forget the stored registration for this pair (DELETE) and register automatically again.
 *   save        Save registration to study: a DICOM REG object written into the current study by the store
 *               (this.api.store), only ever on this explicit action. Offered only with a store that can write one: a
 *               host's registrationStore plugin (DcmnormViewer.start({ plugins })), an api passed here, or the session's
 *               sink when it stores "reg" (DcmnormViewer.sink(): the page's memory store then writes the REG through
 *               DVStudySave.storeRegistration). Without any of them the memory store can't (its store() is a 404), so the
 *               action is not shown.
 *               The user's own saved REG (its marker's user is the current user) is shown as the saved REG, and Save is
 *               off while it is shown unchanged. A later edit of the pair (Adjust + Enter, an accepted rigid result,
 *               Re-sync, Reset) puts the reader's edge over it and Save stores a new REG that supersedes it; until then a
 *               re-read of the study's REG objects (a saved object joined the study) does not bring the own REG back over
 *               that edit. Another user's REG still ranks as dicom-reg, the strongest.
 *   scanner     Use scanner coordinates: raw patient coordinates across studies (the pre-identity), grid-wide.
 *
 * A pane in 3D shows no plane (plgResolvePaneBasis is null): it has no registration line and no menu, and an
 * adjustment running in it ends.
 *
 * The reading frame is the frame of the current study's pane (the active one when it shows the current study, else
 * the first): every other frame is registered to it. A scout/localizer and a breast image are never registered.
 *
 * Plain global (classic script) like pane-link-controller.js; module.exports under node for tests.
 */
(function (DV, $) {
// The viewer's i18n.js; a test that runs this file by itself has none: English.
const { t } = typeof DVI18n !== "undefined" ? DVI18n
  : typeof require === "function" ? require("./i18n.js") : { t: (s, p) => (p ? s.replace(/\{(\w+)\}/g, (a, k) => (k in p ? String(p[k]) : a)) : s) };

const FR_AUTO_MIN_CONFIDENCE = 0.3;
// Why a pair wasn't registered automatically, by the error's code.
const FR_FAILURE_NOTES = Object.freeze({
  LOW_CONFIDENCE: "no confident automatic match",
  SINGLE_IMAGE: "single image",
  REGISTRATION_TOO_FEW_SLICES: "too few slices",
  REGISTRATION_NO_OVERLAP: "no overlap found",
  REGISTRATION_TIMEOUT: "took too long",
  REGISTRATION_SIDE_UNKNOWN: "the files don't say which side",
  DV_REGISTRATION_MEMORY: "series too large",
  OTHER_SIDE: "other side",
  PATIENT: "patient not confirmed",
});

// Those that the line itself says: the reader can do something about them.
const FR_AUTO_UNAVAILABLE = "automatic registration unavailable";

const FR_SAID_NOTES = Object.freeze(new Set([FR_FAILURE_NOTES.OTHER_SIDE, FR_FAILURE_NOTES.PATIENT, FR_FAILURE_NOTES.REGISTRATION_SIDE_UNKNOWN]));

// The words of the ids above, where they are shown: the ids themselves are stored (an edge's quality) and compared.
function frSourceText(source) {
  switch (source) {
    case "dicom-reg": return t("DICOM REG");
    case "manual": return t("manual");
    case "rigid": return t("rigid");
    case "captured": return t("captured");
    case "auto": return t("auto");
    default: return source;
  }
}

// A note: one of FR_FAILURE_NOTES (or "automatic registration unavailable"), else the source's own words, as they are.
function frNoteText(note) {
  switch (note) {
    case FR_FAILURE_NOTES.LOW_CONFIDENCE: return t("no confident automatic match");
    case FR_FAILURE_NOTES.SINGLE_IMAGE: return t("single image");
    case FR_FAILURE_NOTES.REGISTRATION_TOO_FEW_SLICES: return t("too few slices");
    case FR_FAILURE_NOTES.REGISTRATION_NO_OVERLAP: return t("no overlap found");
    case FR_FAILURE_NOTES.REGISTRATION_TIMEOUT: return t("took too long");
    case FR_FAILURE_NOTES.REGISTRATION_SIDE_UNKNOWN: return t("the files don't say which side");
    case FR_FAILURE_NOTES.DV_REGISTRATION_MEMORY: return t("series too large");
    case FR_FAILURE_NOTES.OTHER_SIDE: return t("other side");
    case FR_FAILURE_NOTES.PATIENT: return t("patient not confirmed");
    case FR_AUTO_UNAVAILABLE: return t("automatic registration unavailable");
    default: return note;
  }
}

// A rigid result's quality label ("good" | "fair" | "poor"), as it is shown.
function frQualityText(label) {
  switch (label) {
    case "good": return t("good");
    case "fair": return t("fair");
    case "poor": return t("poor");
    default: return label;
  }
}

// What stands in a Patient ID for "nobody knows": two studies that share one needn't be one patient's.
const FR_NO_ID = Object.freeze(new Set(["UNKNOWN", "UNKN", "UNK", "NOTKNOWN", "UNIDENTIFIED", "UNSPECIFIED", "UNDEFINED", "NONE", "NULL", "NIL", "NO", "NOT", "NA", "NOID",
  "AVAILABLE", "APPLICABLE", "ANONYMOUS", "ANONYMIZED", "ANONYMISED", "ANONYM", "ANON", "DEIDENTIFIED", "DE", "IDENTIFIED", "PATIENT", "ID", "TEST"]));

// What a study's headers say of whose it is: a correction of it after a registration was asked for takes that back.
function frPatientOf(metadata) {
  const text = (value) => String(Array.isArray(value) ? value[0] : value == null ? "" : value).trim();
  return ["PatientID", "IssuerOfPatientID", "PatientBirthDate"].map((name) => text(metadata && metadata[name]));
}

function frProvesPatient(metadata) {
  const text = (value) => String(Array.isArray(value) ? value[0] : value == null ? "" : value).trim();
  const words = text(metadata && metadata.PatientID).toUpperCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const repeated = (value) => /^(.)\1*$/su.test(value);
  const birthDate = text(metadata && metadata.PatientBirthDate).replace(/[.-]/g, "");
  // Nobody whose studies are read was born in 1900 or before; 19000101, 18000101 and 00010101 stand for "unknown".
  return words.length > 0 && !FR_NO_ID.has(words.join("")) && !words.every((word) => FR_NO_ID.has(word)) && !repeated(words.join(""))
    && /^\d{8}$/.test(birthDate) && !repeated(birthDate) && birthDate >= "19010101" && birthDate < "21000101";
}

// Where stored registrations are kept: this page's memory (a host's registrations API client is not part of
// this viewer). It answers as that API did, so the reader's actions read the same: list, save (PUT: one record per frame
// pair, its id and version), remove, and store (a REG object into the study). Never rejects: {status, body}.
// store(id, {version, fixedInstances, movingInstances}): with `storeReg(record, {fixedInstances, movingInstances}) ->
// Promise<boolean>` (the session's sink, through DVStudySave.storeRegistration) the record of `id` is written as a REG:
// 200 {body: record}, 422 (an unknown id, or a side without a frame of reference), 500 (the store failed). Without it there
// is nowhere to write one: 404.
// A host gives its own with the same methods: the registrationStore plugin (DcmnormViewer.start({ plugins:
// { registrationStore } })), or new PaneRegistration(link, { api }).
function frCreateMemoryRegistrationStore({ storeReg } = {}) {
  const records = new Map(); // "moving|fixed" -> record
  // Another page's, or a host's, is never the same.
  const newId = () => `reg-${Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) => n.toString(16).padStart(8, "0")).join("")}`; // eslint-disable-line no-undef
  const keyOf = (record) => `${record.moving && record.moving.forUid}|${record.fixed && record.fixed.forUid}`;
  return {
    list: (studyUids) => {
      const wanted = new Set(studyUids || []);
      const registrations = [...records.values()].filter((r) => wanted.has(r.fixed.studyUid) || wanted.has(r.moving.studyUid));
      return Promise.resolve({ status: 200, body: { registrations } });
    },
    save: (record) => {
      const key = keyOf(record);
      const previous = records.get(key);
      if (previous && Number.isInteger(record.version) && record.version !== previous.version) {
        return Promise.resolve({ status: 409, body: { registration: previous } });
      }
      const saved = { ...record, id: previous ? previous.id : newId(), version: previous ? previous.version + 1 : 1 };
      records.set(key, saved);
      return Promise.resolve({ status: 200, body: saved });
    },
    remove: (id) => {
      for (const [key, record] of records) if (record.id === id) records.delete(key);
      return Promise.resolve({ status: 204, body: null });
    },
    store: (id, { fixedInstances, movingInstances } = {}) => {
      if (typeof storeReg !== "function") return Promise.resolve({ status: 404, body: null });
      const record = [...records.values()].find((r) => r.id === id);
      if (!record || !frHasFrameOfReference(record.fixed) || !frHasFrameOfReference(record.moving)) return Promise.resolve({ status: 422, body: null });
      return Promise.resolve()
        .then(() => storeReg(record, { fixedInstances: fixedInstances || [], movingInstances: movingInstances || [] }))
        .then((ok) => (ok ? { status: 200, body: record } : { status: 500, body: null }), () => ({ status: 500, body: null }));
    },
  };
}

// A side of a record whose frame is a real FrameOfReferenceUID (not the `series:<uid>` key of a series without one).
function frHasFrameOfReference(side) {
  const uid = side && side.forUid;
  return typeof uid === "string" && /^[0-9.]+$/.test(uid);
}

// The save controller (src/viewer/study-save.js), or null.
function frStudySave() {
  return (typeof globalThis !== "undefined" && globalThis.DVStudySave) || null;
}

// Whether something of the study is on its way to the server, queued by the session's sink: the registration just stored.
function frStudySaveQueued() {
  const save = frStudySave();
  return !!(save && typeof save.state === "function" && save.state().queued);
}

// How many status lines the save controller has set (state().statusSeq), 0 when it has none.
function frStudySaveStatusSeq() {
  const save = frStudySave();
  try {
    return save && typeof save.state === "function" ? Number(save.state().statusSeq) || 0 : 0;
  } catch (error) {
    return 0;
  }
}

// The session's sink when it can store a REG object (DcmnormViewer.sink()), or null.
function frRegSink() {
  const viewer = typeof window !== "undefined" ? DV.DcmnormViewer : undefined; // eslint-disable-line no-undef
  const sink = viewer && typeof viewer.sink === "function" ? viewer.sink() : null;
  return sink && sink.capabilities && typeof sink.capabilities.has === "function" && sink.capabilities.has("reg") ? sink : null;
}

// The save controller's current user key (lower-case), "" when nobody is known yet.
function frCurrentUser() {
  const save = frStudySave();
  return save && typeof save.user === "function" ? String(save.user() || "").toLowerCase() : "";
}

// The (0099,xx11) marker's user of a flat instance (lower-case), "" when it has none.
function frMarkerUser(instance) {
  const tags = typeof globalThis !== "undefined" ? globalThis.DVPrivateTags : null;
  if (!tags || typeof tags.privateText !== "function") return "";
  try {
    const marker = JSON.parse(tags.privateText(instance || {}, tags.ELEMENT_MARKER) || "null");
    return marker && marker.v === 1 ? String(marker.user || "").toLowerCase() : "";
  } catch (error) {
    return "";
  }
}

// The SOPs a later object of their owner replaced (study-store.js), or none.
function frSupersededSops(metadata) {
  const fn = typeof globalThis !== "undefined" ? DV.supersededSopUids : null;
  try {
    return typeof fn === "function" ? fn(metadata) : new Set();
  } catch (error) {
    return new Set();
  }
}

function frFormatMm(v) {
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
}

// How far a moving -> fixed transform moves the anatomy at `point` (fixed patient mm, the reading pane's slice centre):
// point - M^-1 point. For a translation that is its translation; for a rigid transform it is the shift at that level,
// not the matrix's translation column (which, with a rotation about a distant centre, means nothing to a reader).
function frShiftAt(matrix, point) {
  const inverse = DV.frInvert(matrix);
  if (!inverse || !point) return DV.frTranslationOf(matrix);
  const q = DV.frApplyPoint(inverse, point);
  return [point[0] - q[0], point[1] - q[1], point[2] - q[2]];
}

// "Δ +1.0, -2.0, +22.4 mm" plus " · 3.3°" when there is a rotation.
function frDescribeTransform(matrix, point) {
  const angle = DV.frRotationAngleDeg(matrix);
  return `Δ ${frShiftAt(matrix, point).map(frFormatMm).join(", ")} mm${angle > 0.05 ? ` · ${angle.toFixed(1)}°` : ""}`;
}

// What a result that isn't poor was checked on, where the source says it: how many mm of the body both series show, in which
// part of the fixed frame (a box, patient mm), and the names of the two, as they were when it was asked for (frSeriesNames). The
// edge is for every series of the two frames.
function frCheckedOn(result, series) {
  const { checkedPart, sharedMm } = result;
  const corner = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
  if (frRigidLabel(result) === "poor" || !checkedPart || !corner(checkedPart.from) || !corner(checkedPart.to)) return {};
  return { checked: { mm: Math.round(sharedMm), from: checkedPart.from, to: checkedPart.to, series } };
}

function frSeriesNames(...panes) {
  return panes.map((p) => DV.getSeriesDisplayLabel(p.controller.selectedSeries)); // eslint-disable-line no-undef
}

// Whether a pane's image, as deep as its slice, has nothing in a box {from, to}: each a centre with three half axes, apart along
// one of their axes or of the axes' cross products. matrix: the pane's frame -> the box's.
function frImageMissesBox(basis, matrix, { from, to }) {
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const centre = basis.mode === "mpr" ? basis.origin : DV.plgPatientPointFromPixel(basis, (basis.width - 1) / 2, (basis.height - 1) / 2);
  const image = [[basis.rowDir, basis.width * basis.mmPerPxCol], [basis.colDir, basis.height * basis.mmPerPxRow], [basis.normal, basis.thicknessMm || 0]]
    .map(([direction, mm]) => DV.mprScale(DV.frApplyDirection(matrix, direction), mm / 2));
  const box = [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? (to[i] - from[i]) / 2 : 0)));
  const between = DV.mprSub(DV.frApplyPoint(matrix, centre), from.map((v, i) => (v + to[i]) / 2));
  const units = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const directions = [basis.rowDir, basis.colDir, basis.normal].map((direction) => DV.frApplyDirection(matrix, direction));
  const axes = [...units, ...directions, ...units.flatMap((unit) => directions.map((direction) => cross(unit, direction)))];
  return axes.some((axis) => Math.abs(DV.mprDot(between, axis)) > [...image, ...box].reduce((sum, half) => sum + Math.abs(DV.mprDot(half, axis)), 1e-6));
}

// A captured fallback nobody confirmed.
function frIsUnconfirmed(edge) {
  return !!(edge && edge.source === "captured" && edge.quality && edge.quality.unconfirmed);
}

// What speaks against an edge, by itself and by the side: once each.
function frNotes({ note, side }) {
  return [...new Set([note, side].filter(Boolean))];
}

// A rigid result's label, "poor" when the server said so (or gave none).
function frRigidLabel(result) {
  return (result && result.qualityLabel) || "poor";
}

// The host's registrationStore plugin (src/start.js), or null.
function frHostRegistrationStore() {
  const viewer = typeof window !== "undefined" ? DV.DcmnormViewer : undefined; // eslint-disable-line no-undef
  if (!viewer || typeof viewer.can !== "function" || !viewer.can("registrationStore")) return null;
  return viewer.plugins().registrationStore || null;
}

class PaneRegistration {
  constructor(link, { api, request, setStatus } = {}) {
    this.link = link;
    this.registry = link.registry;
    const plugin = frHostRegistrationStore();
    // No host store: a session sink that stores "reg" writes the REG through the save controller.
    const sinkStore = !api && !plugin && frRegSink()
      ? frCreateMemoryRegistrationStore({ storeReg: (record, instances) => {
        const save = frStudySave();
        return save && typeof save.storeRegistration === "function" ? save.storeRegistration(record, instances) : false;
      } })
      : null;
    this.api = api || plugin || sinkStore || frCreateMemoryRegistrationStore();
    // What can write a REG object into the study (a host's, or the sink's). A store made of the host's
    // `stores.registrations` (src/config/stores.js) may write through the sink.
    this._studyStore = api || plugin || sinkStore;
    this._sinkStore = !!sinkStore || !!(plugin && plugin.throughSink);
    this._hostStore = !!(plugin && plugin.ofHost);
    this._request = request || null;
    this.setStatus = setStatus || ((text) => { if (typeof DV.setStatusText === "function") DV.setStatusText(text); }); // eslint-disable-line no-undef
    this.status = new Map(); // pairKey -> { state: "pending" | "done" | "failed" | "resetting", kind, note, told }
    this.records = new Map(); // pairKey -> the stored record (its id and version, for the next PUT)
    this.frames = new Map(); // frame key -> { studyUid, seriesUid, forUid, patientId, modality }
    this.adjusting = null; // { controller, movingKey, fixedKey, before }
    this.preview = null; // { movingKey, fixedKey, before, result, label, asked: what its files said when it was asked for }
    // A kept edge -> { key: the two series it was first shown on, images: [Map(sop -> content)] of them then, changed }
    // (_imagesChanged).
    this._madeOn = new WeakMap();
    // The runs whose result is still wanted: { pairKey, movingKey, fixedKey, requestId }. One that isn't any more is
    // cancelled at the source (_drop), and an answer that comes all the same is ignored.
    this._rigidRun = null;
    this._autoRuns = new Map(); // pairKey -> the automatic run
    // pairKey -> what its last automatic registration was asked for: { movingKey, fixedKey, sides, pair, content (of the two
    // series when its edge was set, _contentOf; null before) }
    this._autoAsked = new Map();
    this._asked = new Map(); // pairKey -> its last run, over or not, in the order asked: the source may hold the last one's volumes
    this._seriesSides = new WeakMap(); // a series' metadata -> what its files say of the side it shows
    this._regStudies = new Map(); // studyUid -> the metadata whose REG objects were read (a reload is read again)
    this._regSeen = new Set(); // REG SOP Instance UIDs already put into the graph
    this._edited = new Set(); // pairKeys the reader edited since their last save to the study
    this._storing = new Set(); // pairKeys whose REG is being stored
    // A saved object joined a study: its REG objects are read again (a new own REG shows as the saved one). close() removes it.
    this._doc = typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : null; // eslint-disable-line no-undef
    this._onMetadataChanged = () => {
      this._seriesSides = new WeakMap(); // headers may have changed in place
      if (this.link.enabled && this.grid && typeof this.link.refreshOverlays === "function") this.link.refreshOverlays();
    };
    if (this._doc) this._doc.addEventListener("dv:study-metadata-changed", this._onMetadataChanged);
    this._storedRequests = new Map(); // sorted study set -> "pending" | "loaded" | "failed"
    this._listens = this._storeListens();
  }

  // Whether the host's own store is asked, by its config as it is now (src/config/stores.js).
  _storeListens() {
    return !this._hostStore || this.api.listens !== false;
  }

  // The host's config changed: its store is asked again when it is used from now on, or didn't answer before.
  configChanged() {
    if (!this._hostStore || this._closed) return;
    const was = this._listens;
    this._listens = this._storeListens();
    if (!this._listens) return;
    let again = false;
    for (const [key, state] of [...this._storedRequests]) {
      if (was && state !== "failed") continue;
      this._storedRequests.delete(key);
      again = true;
    }
    if (again) this.link.refreshOverlays();
  }

  get grid() {
    return this.link.grid;
  }

  // The grid is going away (PaneLinkController.destroy): the document listener goes with it, and what is still asked
  // for says nothing more.
  close() {
    this._closed = true;
    this.setStatus = () => {};
    if (this._doc) this._doc.removeEventListener("dv:study-metadata-changed", this._onMetadataChanged);
    this._doc = null;
    this._dropRuns();
  }

  // The source stops working on `run`, where it can.
  _drop(run) {
    const source = this.grid && this.grid.source;
    if (run.requestId && source && typeof source.cancel === "function") source.cancel([run.requestId]);
  }

  // The automatic run of a pair is no longer wanted.
  _dropAuto(pairKey) {
    const run = this._autoRuns.get(pairKey);
    if (!run) return;
    this._autoRuns.delete(pairKey);
    this.status.delete(pairKey);
    this._drop(run);
  }

  // The rigid run is no longer wanted.
  _dropRigid() {
    const run = this._rigidRun;
    if (!run) return;
    this._rigidRun = null;
    if (this.status.get(run.pairKey) && this.status.get(run.pairKey).kind === "rigid") this.status.delete(run.pairKey);
    this.setStatus(t("Rigid registration stopped."));
    this._drop(run);
  }

  // Every run that is no longer wanted: all of them, or with `panes` those of a pair that is no longer on screen, and a
  // preview nobody sees. While a pane's images are still loading, what it will show isn't known; a document never says.
  _dropRuns(panes = null) {
    const loading = ({ key, controller }) => !key && controller.selectedSeries && DV.getSeriesImageInstances(controller.selectedSeries).length > 0;
    if (panes && panes.some(loading)) return;
    const gone = (pair) => !panes || ![pair.movingKey, pair.fixedKey].every((key) => panes.some((p) => p.key === key));
    [...this._autoRuns.values()].filter(gone).forEach((run) => this._dropAuto(run.pairKey));
    if (this._rigidRun && gone(this._rigidRun)) this._dropRigid();
    if (this.preview && gone(this.preview)) this.rejectRigid({ quiet: true });
    const last = [...this._asked.values()].pop();
    [...this._asked.values()].filter(gone).forEach((run) => this._asked.delete(run.pairKey));
    if (!last || !gone(last)) return;
    const source = this.grid && this.grid.source;
    if (source && typeof source.releaseRegistration === "function") source.releaseRegistration();
  }

  _remember(run) {
    this._asked.delete(run.pairKey);
    this._asked.set(run.pairKey, run);
  }

  // What the files of two panes' series say of the side of the body that they show (plgSideRelation). Asked at every scroll step:
  // a series is read once for as many instances as it has.
  _sides(...panes) {
    return this._sidesOf(...panes.map(({ controller, descriptor }) => ({ study: controller.studyEntry && controller.studyEntry.metadata, seriesUid: descriptor.seriesInstanceUID })));
  }

  _sidesOf(...shown) {
    return DV.plgSideRelation(...shown.map(({ study: metadata, seriesUid }) => {
      const study = metadata || {};
      const series = (study.series || []).find((s) => DV.plgText(s.SeriesInstanceUID) === seriesUid) || {};
      const instances = series.instances || [];
      const known = this._seriesSides.get(series);
      if (known && known.count === instances.length) return known.sides;
      const sides = DV.plgSidesOf({ images: instances.filter((instance) => instance.Rows), texts: [series.SeriesDescription, study.StudyDescription] });
      this._seriesSides.set(series, { count: instances.length, sides });
      return sides;
    }));
  }

  // Whether two panes show one study, or two that are provably of one patient (studyRefusal): the source says so, or their Patient
  // ID and birth date are the same and neither only stands for "unknown". A prior may be shown beside the current study with such
  // a one, where the reader sees whose it is; a registration says that two images are of one body.
  _samePatient(a, b) {
    return this._onePatient(...[a, b].map(({ controller, descriptor }) => ({ studyUid: descriptor.studyInstanceUID, study: controller.studyEntry && controller.studyEntry.metadata })));
  }

  // A source that says whose studies are one patient's (samePatient) is believed, whatever the headers say; a correction of
  // them after a run was asked for is _dropUnproven's (frPatientOf).
  _onePatient(a, b) {
    if (a.studyUid === b.studyUid) return true;
    const source = this.grid && this.grid.source;
    if (DV.studyRefusal(source, ...[a, b].map(({ studyUid, study }) => ({ studyInstanceUID: studyUid, metadata: study })))) return false;
    if (typeof (source && source.samePatient) !== "function") return frProvesPatient(a.study);
    try {
      return source.samePatient(a.studyUid, b.studyUid) === true;
    } catch (error) {
      return false;
    }
  }

  // What is known of a pair of panes before anything is asked: when it changes, a pair that wasn't registered is asked again.
  _told(fixed, moving) {
    return `${this._sides(fixed, moving)} ${this._samePatient(fixed, moving)}`;
  }

  // What the files of two series (pair: { studyUid, seriesUid } each) say now: { sides, onePatient }, or null while a study isn't loaded.
  _filesSay(pair, panes) {
    const has = (study, seriesUid) => (study.series || []).some((series) => DV.plgText(series.SeriesInstanceUID) === seriesUid);
    const store = this.grid.studyStore;
    const shown = pair.map(({ studyUid, seriesUid }) => {
      const entries = panes.filter(({ descriptor }) => descriptor && descriptor.studyInstanceUID === studyUid).map(({ controller }) => controller.studyEntry);
      if (store && typeof store.getEntry === "function") entries.push(store.getEntry(studyUid));
      const known = entries.map((entry) => entry && entry.metadata).filter(Boolean);
      return { studyUid, seriesUid, study: known.find((study) => has(study, seriesUid)) || known[0] };
    });
    if (shown.some(({ study }) => !study)) return null;
    return { sides: this._sidesOf(...shown), onePatient: this._onePatient(...shown), patients: JSON.stringify(shown.map(({ study }) => frPatientOf(study))) };
  }

  _seriesPair(...panes) {
    return panes.map(({ descriptor }) => ({ studyUid: descriptor.studyInstanceUID, seriesUid: descriptor.seriesInstanceUID }));
  }

  // What a correction of the files says against the rigid preview since it was asked for, as a note, or null.
  _previewConcern() {
    const { pair, sides, onePatient } = this.preview.asked;
    const now = this._filesSay(pair, this._panes());
    if (!now) return null;
    if (now.sides === "other") return FR_FAILURE_NOTES.OTHER_SIDE;
    if (onePatient && !now.onePatient) return FR_FAILURE_NOTES.PATIENT;
    return sides && !now.sides ? FR_FAILURE_NOTES.REGISTRATION_SIDE_UNKNOWN : null;
  }

  // What the preview's line and menu say besides its label: that nothing says the side, and what was corrected since.
  _previewNotes(concern = this._previewConcern()) {
    return [...new Set([this.preview.result.sideNote, concern].filter(Boolean))];
  }

  // The automatic runs and registrations of two series whose files now say less than when they were asked for (another patient,
  // the other side, no longer one side) go: these two series, not others of the same frames that the panes show by now. One that
  // the reader saved is the reader's, and stays.
  // An automatic registration that was found on images that aren't those of the two series any more (one of them came, went
  // or was replaced since: _contentOf) goes too, and is run again on what they are now.
  _dropUnproven(panes) {
    this._dropStalePreview();
    [...this._autoAsked].forEach(([pairKey, asked]) => {
      const { movingKey, fixedKey, sides, pair } = asked;
      const isOther = asked.content != null && this._contentOf(pair) !== asked.content;
      if (isOther) asked.content = null;
      const now = isOther ? null : this._filesSay(pair, panes);
      const isCorrected = !!now && asked.patients != null && now.patients !== asked.patients;
      if (!isOther && (!now || (!isCorrected && now.onePatient && now.sides !== "other" && (!sides || now.sides === sides)))) return;
      this._dropAuto(pairKey);
      const found = this.registry.getEdge(movingKey, fixedKey);
      if (!found || found.edge.source !== "auto" || found.edge.stored) return;
      const status = this.status.get(pairKey);
      if (status && status.state === "done") this.status.delete(pairKey);
      this.registry.removeEdge(movingKey, fixedKey);
      if (!isCorrected || !now.onePatient) return;
      // A source that says whose they are (onePatient still) would have it run again by itself: it is the reader's to start now,
      // as for two studies that aren't provably one patient's.
      asked.patients = now.patients;
      const [m, f] = [movingKey, fixedKey].map((key) => panes.find((p) => p.key === key && p.basis));
      if (m && f) this._capture(m, f, { note: FR_FAILURE_NOTES.PATIENT, unconfirmed: true });
      this.status.set(pairKey, { state: "failed", kind: "auto", note: FR_FAILURE_NOTES.PATIENT, told: m && f ? this._told(f, m) : null });
      this.setStatus(t("The patient of the prior or the current study was corrected since they were registered automatically: the registration is taken back. Registration > Register automatically, or Adjust registration, aligns them again."));
    });
  }

  // A rigid preview found on images that aren't those of its two series any more (one of them came, went, was replaced or
  // withdrawn since: _contentOf) goes, as an automatic registration does; it is the reader's to run again. -> whether it went.
  _dropStalePreview() {
    const asked = this.preview && this.preview.asked;
    if (!asked || asked.content == null || this._contentOf(asked.pair) === asked.content) return false;
    this.rejectRigid({ quiet: true });
    this.setStatus(t("The images of the prior or the current series changed since the rigid registration was made: its result is not kept. Registration > Rigid registration runs it again."));
    return true;
  }

  // Whether an image of the two series that `p` and `reading` show was replaced or removed since the viewer had `edge`: what the
  // source says of each instance's content (seriesContent) against what it said when the edge was first shown on them. One that
  // came since is taken in, and changes nothing. False from a source without seriesContent (local files don't change).
  _imagesChanged(edge, p, reading) {
    const source = this.grid && this.grid.source;
    if (!source || typeof source.seriesContent !== "function") return false;
    const series = [p, reading].map(({ descriptor }) => ({ studyUid: descriptor.studyInstanceUID, seriesUid: descriptor.seriesInstanceUID }));
    const now = series.map(({ studyUid, seriesUid }) => {
      try {
        return new Map(source.seriesContent(studyUid, seriesUid) || []);
      } catch (error) {
        return new Map();
      }
    });
    const key = series.map(({ studyUid, seriesUid }) => `${studyUid}|${seriesUid}`).join(" ");
    const made = this._madeOn.get(edge);
    if (!made || made.key !== key) {
      this._madeOn.set(edge, { key, images: now, changed: false });
      return false;
    }
    made.images.forEach((was, i) => {
      for (const [sop, content] of was) if (now[i].get(sop) !== content) made.changed = true;
      for (const [sop, content] of now[i]) if (!was.has(sop)) was.set(sop, content);
    });
    return made.changed;
  }

  // What the source says of the content of two series ({ studyUid, seriesUid } each) now: it changes when one of their images
  // comes, goes or is replaced. "" from a source whose files don't change (local files).
  _contentOf(pair) {
    const source = this.grid && this.grid.source;
    if (!source || typeof source.contentVersion !== "function") return "";
    return pair.map(({ studyUid, seriesUid }) => {
      try {
        return String(source.contentVersion(studyUid, seriesUid));
      } catch (error) {
        return "";
      }
    }).join(" ");
  }

  // Whether the grid's StudySource can do `capability` (study-source.js); none, or one without can, can.
  _sourceCan(capability) {
    const source = this.grid && this.grid.source;
    return !source || typeof source.can !== "function" || source.can(capability);
  }

  request(action, payload) {
    if (this._request) return this._request(action, payload);
    const socket = this.grid && this.grid.source;
    if (!socket || typeof socket.wsRequest !== "function") return Promise.reject(Object.assign(new Error("no render connection"), { code: "NO_SOCKET" }));
    return socket.wsRequest(action, payload);
  }

  // ---- What is on screen ----

  _panes() {
    return this.grid.controllers.map((controller) => {
      const descriptor = DV.plgPaneLinkDescriptor(controller);
      const key = DV.frFrameKey(descriptor);
      if (descriptor && key) {
        this.frames.set(key, {
          studyUid: descriptor.studyInstanceUID,
          seriesUid: descriptor.seriesInstanceUID,
          forUid: key,
          patientId: descriptor.patientId,
          modality: descriptor.modality,
        });
      }
      return { controller, descriptor, key, basis: descriptor ? DV.plgResolvePaneBasis(controller) : null };
    });
  }

  _pane(controller, panes = this._panes()) {
    return panes.find((p) => p.controller === controller) || null;
  }

  _volumetric(p) {
    return !!(p && p.descriptor && p.basis && DV.FR_REGISTRABLE_MODALITIES.has(p.descriptor.modality) && !p.descriptor.isScout && !p.descriptor.isBreast);
  }

  // The current study's pane every other frame registers to. Its frame of reference (the reference frame) is that of
  // the first volumetric current-study pane in grid order, never the active pane's: a click on a pane's HUD line
  // or menu activates that pane, and for two frames of one study (a CT and an MR) that used to flip the pair - the MR
  // became the reference and its menu opened all disabled. Within the reference frame (one frame, or a current with
  // its priors: as before) the active pane stands for it, else the first.
  _readingPane(panes) {
    const current = this.grid.currentStudyUid;
    const candidates = panes.filter((p) => this._volumetric(p) && (!current || p.descriptor.studyInstanceUID === current));
    if (!candidates.length) return null;
    const inFrame = candidates.filter((p) => p.key === candidates[0].key);
    return inFrame.find((p) => p.controller === this.grid.activeController) || inFrame[0];
  }

  // The pane of frame `key` best placed to stand for it next to `other` (the most parallel plane).
  _bestPaneOfFrame(panes, key, other) {
    const list = panes.filter((p) => p.key === key && this._volumetric(p));
    if (!list.length) return null;
    if (!other || !other.basis) return list[0];
    return list.reduce((best, p) => (Math.abs(DV.mprDot(p.basis.normal, other.basis.normal)) > Math.abs(DV.mprDot(best.basis.normal, other.basis.normal)) ? p : best));
  }

  // The panes that stand for the frames `key` and `reading.key` in an automatic run: where several show them, not two that
  // state different sides.
  _panesOfFrames(panes, key, reading) {
    const of = (frame) => panes.filter((p) => p.key === frame && this._volumetric(p));
    const pairs = of(key).flatMap((moving) => [this._bestPaneOfFrame(panes, reading.key, moving), ...of(reading.key)].map((fixed) => ({ fixed, moving })));
    return pairs.find(({ fixed, moving }) => this._sides(fixed, moving) !== "other") || pairs[0];
  }

  // The pair a pane takes part in: { moving (this pane), fixed (the reading pane of the pair), pairKey } or null. `asked`: the
  // pane whose menu it is for; one of the reading frame is the fixed one, unless another is more parallel to the moving one.
  _pairFor(controller, panes = this._panes(), asked = null) {
    const p = this._pane(controller, panes);
    const reading = this._readingPane(panes);
    if (!p || !reading || !this._volumetric(p) || p.key === reading.key) return null;
    if (!DV.frRegistrable(reading.descriptor, p.descriptor)) return null;
    const best = this._bestPaneOfFrame(panes, reading.key, p) || reading;
    const own = asked && panes.find((one) => one.controller === asked && one.key === reading.key && this._volumetric(one));
    const along = (one) => Math.abs(DV.mprDot(one.basis.normal, p.basis.normal));
    const fixed = own && along(own) >= along(best) - 1e-6 ? own : best;
    return { moving: p, fixed, pairKey: DV.frPairKey(p.key, reading.key) };
  }

  // The pane that a pane's menu is about: itself, and for one in the reading frame, which moves to nothing, the other one
  // that can be registered to it, when the panes show one such frame only.
  _menuPane(controller, panes = this._panes()) {
    const p = this._pane(controller, panes);
    const reading = this._readingPane(panes);
    if (!p || !reading || !this._volumetric(p) || p.key !== reading.key) return controller;
    const others = new Set(panes.filter((other) => this._pairFor(other.controller, panes)).map((other) => other.key));
    if (others.size !== 1) return controller;
    return this._bestPaneOfFrame(panes, [...others][0], p).controller;
  }

  // The pair a pane's menu is about, with what its two panes show: the menu's entries are for these positions.
  shownPair(controller) {
    const pair = this._pairFor(this._menuPane(controller), undefined, controller);
    if (!pair) return "";
    return JSON.stringify([pair.pairKey, ...[pair.moving, pair.fixed].map((p) => p.controller.shownContent())]);
  }

  // ---- Keeping the graph filled (PaneLinkController.refreshOverlays -> update) ----

  linkChanged(enabled) {
    if (enabled) return;
    this._endInteraction();
    this._dropRuns();
  }

  update() {
    const panes = this._panes();
    // A pane that left its plane (3D: no basis, no linking) or its series ends an adjustment there.
    if (this.adjusting) {
      const p = this._pane(this.adjusting.controller, panes);
      if (!this._volumetric(p) || p.key !== this.adjusting.movingKey) this.cancelAdjust({ quiet: true });
    }
    this._dropRuns(panes);
    this._dropUnproven(panes);
    if (this.link.enabled) {
      this._readDicomRegistrations(panes);
      const storedReady = this._loadStored(panes);
      const reading = this._readingPane(panes);
      if (reading && storedReady && !this.registry.useScannerCoordinates && this._sourceCan("register")) {
        const others = panes.filter((p) => this._volumetric(p) && p.key !== reading.key && DV.frRegistrable(reading.descriptor, p.descriptor));
        new Set(others.map((p) => p.key)).forEach((key) => {
          const { fixed, moving } = this._panesOfFrames(panes, key, reading);
          const pairKey = DV.frPairKey(key, reading.key);
          const last = this.status.get(pairKey);
          const direct = this.registry.getEdge(key, reading.key);
          const open = !this.adjusting && (!direct || frIsUnconfirmed(direct.edge));
          if (last && last.state === "failed" && open && last.told !== this._told(fixed, moving)) {
            this.status.delete(pairKey);
            this.registry.removeEdge(key, reading.key);
          }
          if (this.status.has(pairKey) || this.registry.transform(key, reading.key)) return;
          this._autoRegister(fixed, moving);
        });
      }
    }
    panes.forEach((p) => this._renderHud(p.controller, panes));
  }

  // DICOM REG objects of every open study: once per study, and again when its metadata is reloaded (a saved object joined
  // it), then only the REG objects not read before. A REG a later one of its owner superseded is not an edge. The current
  // user's own REG does not replace the reader's edit of its pair that is not saved yet; another user's REG ranks as
  // dicom-reg.
  _readDicomRegistrations(panes) {
    const store = this.grid.studyStore;
    if (!store || typeof store.getEntry !== "function") return;
    const studies = new Set(panes.map((p) => p.descriptor && p.descriptor.studyInstanceUID).filter(Boolean));
    studies.forEach((studyUid) => {
      const entry = store.getEntry(studyUid);
      if (!entry || !entry.metadata) return;
      if (this._regStudies.get(studyUid) === entry.metadata) return;
      this._regStudies.set(studyUid, entry.metadata);
      const hidden = frSupersededSops(entry.metadata);
      const me = frCurrentUser();
      const byUser = new Map(); // user -> the SOPs of their newest registrations
      const newest = (user) => {
        const O = globalThis.DVObjects;
        if (!byUser.has(user)) byUser.set(user, O && typeof O.latestOwn === "function" ? new Set(O.latestOwn(entry.metadata, user, "reg:").map((o) => o.sop)) : { has: () => true });
        return byUser.get(user);
      };
      (entry.metadata.series || []).forEach((series) => (series.instances || []).forEach((instance) => {
        const reg = DV.frParseSpatialRegistration(instance);
        if (!reg || (reg.sopInstanceUid && (hidden.has(reg.sopInstanceUid) || this._regSeen.has(reg.sopInstanceUid)))) return;
        const user = frMarkerUser(instance);
        // Of several of one pair that a person saved without knowing of each other, the newest counts.
        if (user && !newest(user).has(reg.sopInstanceUid)) return;
        const own = !!(me && user === me);
        // Held back while the reader's edit of its pair is unsaved: read again once that is saved or gone.
        if (own && reg.edges.some((edge) => this._edited.has(DV.frPairKey(edge.moving, edge.fixed)))) return;
        if (reg.sopInstanceUid) this._regSeen.add(reg.sopInstanceUid);
        reg.edges.forEach((edge) => {
          this.registry.setEdge({
            moving: edge.moving,
            fixed: edge.fixed,
            matrix: edge.matrix,
            source: "dicom-reg",
            type: edge.matrixType === "RIGID" ? (DV.frRotationAngleDeg(edge.matrix) > 1e-6 ? "rigid" : "translation") : edge.matrixType.toLowerCase(),
            stored: true,
            meta: { studyUid, sopInstanceUid: reg.sopInstanceUid, seriesUid: reg.seriesInstanceUid, label: reg.contentLabel, deformable: reg.deformable, user },
          });
        });
      }));
    });
  }

  /** Reads the REG objects of these open studies now, whether panes are linked or not (colour-state.js). */
  readStudies(studyUids) {
    this._readDicomRegistrations(studyUids.map((studyInstanceUID) => ({ descriptor: { studyInstanceUID } })));
  }

  // Stored registrations for the open studies; -> true once they are known (or could not be: an older API).
  _loadStored(panes) {
    const studies = [...new Set(panes.map((p) => p.descriptor && p.descriptor.studyInstanceUID).filter(Boolean))].sort();
    // Nothing to register with one frame on screen.
    if (new Set(panes.map((p) => p.key).filter(Boolean)).size < 2 || !studies.length) return true;
    // Stored registrations are an API feature: a source without the server has none, but for those of the host's own store.
    if (!this._hostStore && !this._sourceCan("server")) return true;
    const key = studies.join(",");
    const state = this._storedRequests.get(key);
    if (state === "loaded" || state === "failed") return true;
    if (state === "pending") return false;
    this._storedRequests.set(key, "pending");
    this.api.list(studies.slice(0, 8)).then((res) => {
      if (this._closed) return;
      if (res.status !== 200 || !res.body || !Array.isArray(res.body.registrations)) {
        this._storedRequests.set(key, "failed");
      } else {
        this._storedRequests.set(key, "loaded");
        // What the reader made here meanwhile is the newer one.
        res.body.registrations.filter((record) => !this._madeHere(record)).forEach((record) => this._adoptRecord(record));
      }
      this.link.refreshOverlays();
    });
    return false;
  }

  _madeHere(record) {
    const { moving, fixed } = record || {};
    if (!moving || !fixed) return false;
    const key = DV.frPairKey(moving.forUid, fixed.forUid);
    return this._edited.has(key) && this.records.has(key);
  }

  // `known`: the quality of the edge that the record was made of. What it was checked on (frCheckedOn) and what is said of its side
  // aren't part of a record.
  _adoptRecord(record, { force = false, known = null } = {}) {
    if (!record || !record.fixed || !record.moving || !DV.frIsMatrix(record.matrix)) return false;
    this.records.set(DV.frPairKey(record.moving.forUid, record.fixed.forUid), record);
    const { checked, side } = known || {};
    return this.registry.setEdge({
      moving: record.moving.forUid,
      fixed: record.fixed.forUid,
      matrix: record.matrix,
      source: record.source === "scanner" ? "manual" : record.source,
      type: record.type,
      quality: checked || side ? { ...record.quality, ...(checked ? { checked } : {}), ...(side ? { side } : {}) } : record.quality || null,
      stored: true,
      meta: record,
    }, { force });
  }

  _autoRegister(fixed, moving, { force = false } = {}) {
    const pairKey = DV.frPairKey(moving.key, fixed.key);
    this._dropAuto(pairKey);
    const run = { pairKey, movingKey: moving.key, fixedKey: fixed.key, requestId: null };
    this._autoRuns.set(pairKey, run);
    this._remember(run);
    this.status.set(pairKey, { state: "pending", kind: "auto" });
    this._renderAll();
    // Slices: image instances, or the frames of an enhanced multi-frame object.
    const images = (p) => DV.getSeriesImageInstances(p.controller.selectedSeries || { instances: [] })
      .reduce((sum, instance) => sum + (typeof DV.getFrameCountForInstance === "function" ? DV.getFrameCountForInstance(instance) : 1), 0);
    const sides = this._sides(fixed, moving);
    const told = this._told(fixed, moving);
    const series = frSeriesNames(fixed, moving);
    const refused = images(moving) < 2 || images(fixed) < 2 ? "SINGLE_IMAGE"
      : sides === "other" ? "OTHER_SIDE"
        : !this._samePatient(fixed, moving) ? "PATIENT" : null;
    const asked = refused
      ? Promise.reject(Object.assign(new Error(FR_FAILURE_NOTES[refused]), { code: refused }))
      : this.request("studies.register", {
        studyInstanceUID: fixed.descriptor.studyInstanceUID,
        fixed: { studyInstanceUID: fixed.descriptor.studyInstanceUID, seriesInstanceUID: fixed.descriptor.seriesInstanceUID },
        moving: { studyInstanceUID: moving.descriptor.studyInstanceUID, seriesInstanceUID: moving.descriptor.seriesInstanceUID },
        mode: "estimate",
        ...(sides === "same" ? { sameSide: true } : {}),
        ...(sides === "midline" ? { midline: true } : {}),
        priority: "texture",
      });
    run.requestId = (asked && asked.requestId) || null;
    this._autoAsked.delete(pairKey);
    if (!refused) {
      const said = this._filesSay(this._seriesPair(fixed, moving), this._panes());
      this._autoAsked.set(pairKey, { movingKey: moving.key, fixedKey: fixed.key, sides, pair: this._seriesPair(fixed, moving), content: null, patients: said ? said.patients : null });
    }
    return Promise.resolve(asked).then((result) => {
      if (this._autoRuns.get(pairKey) !== run) return; // dropped
      this._dropUnproven(this._panes());
      if (this._autoRuns.get(pairKey) !== run) return void this.link.refreshOverlays(); // corrected, and nobody said so
      const confidence = Number(result && result.confidence);
      if (!result || !DV.frIsMatrix(result.matrix) || !(confidence >= FR_AUTO_MIN_CONFIDENCE)) {
        const code = result && result.stopReason === "time-limit" ? "REGISTRATION_TIMEOUT" : "LOW_CONFIDENCE";
        throw Object.assign(new Error("not confident"), { code, confidence, why: code === "LOW_CONFIDENCE" && result && result.qualityNote });
      }
      const rigid = result.type === "rigid";
      this.registry.setEdge({
        moving: moving.key,
        fixed: fixed.key,
        matrix: result.matrix,
        source: "auto",
        type: rigid ? "rigid" : "translation",
        quality: {
          confidence,
          engine: result.engine || null,
          profiles: result.profiles || null,
          ...(rigid ? { label: result.qualityLabel || null, consistent: !!result.consistent, method: "rigid", ...frCheckedOn(result, series) } : {}),
        },
      }, { force });
      // The source answers for the series as they are when it answers (a run on images that changed is run again there).
      const asked = this._autoAsked.get(pairKey);
      if (asked) asked.content = this._contentOf(asked.pair);
      this.status.set(pairKey, { state: "done", kind: "auto" });
    }).catch((error) => {
      if (this._autoRuns.get(pairKey) !== run) return; // dropped
      // Fallback: capture on link, UNCONFIRMED: the HUD and the status bar say how to align it.
      const note = FR_FAILURE_NOTES[error && error.code] || FR_AUTO_UNAVAILABLE;
      const why = error && typeof error.why === "string" ? error.why : null;
      const panes = this._panes();
      const m = this._pane(moving.controller, panes);
      const f = this._pane(fixed.controller, panes);
      if (m && f && m.basis && f.basis && m.key === moving.key && f.key === fixed.key && this._capture(m, f, { note, why, force, unconfirmed: true })) {
        this.setStatus(error && error.code === "OTHER_SIDE"
          ? t("The prior and the current series state different sides of the body, so they are not registered: it is linked at the positions the panes showed, which may not be the same anatomy. Click its \"Not aligned\" line > Align by scrolling: scroll the prior to the current's anatomy, then Enter.")
          : error && error.code === "PATIENT"
            ? t("The prior and the current study aren't provably of the same patient (Patient ID and birth date), so they are not registered automatically: it is linked at the positions the panes showed, which may not be the same anatomy. Click its \"Not aligned\" line > Align by scrolling: scroll the prior to the current's anatomy, then Enter.")
            : error && error.code === "REGISTRATION_SIDE_UNKNOWN"
              ? t("The files of the prior and the current series don't say which side of the body they show, and the images can't tell, so they are not registered automatically (Registration > Rigid registration does it on request: check the side): it is linked at the positions the panes showed, which may not be the same anatomy. Click its \"Not aligned\" line > Align by scrolling: scroll the prior to the current's anatomy, then Enter.")
              : t("The prior could not be registered automatically: it is linked at the positions the panes showed, which may not be the same anatomy. Click its \"Not aligned\" line > Align by scrolling: scroll the prior to the current's anatomy, then Enter."));
      }
      this.status.set(pairKey, { state: "failed", kind: "auto", note, told });
    }).finally(() => {
      if (this._autoRuns.get(pairKey) !== run) return;
      this._autoRuns.delete(pairKey);
      this.link.refreshOverlays();
    });
  }

  // Slice centres (MPR: the plane's origin, already its centre) of two panes taken as the same anatomy.
  _capture(moving, fixed, { note = null, why = null, force = false, persist = false, unconfirmed = false } = {}) {
    const shift = DV.mprSub(this._centre(fixed.basis), this._centre(moving.basis));
    const quality = note || unconfirmed ? { ...(note ? { note } : {}), ...(why ? { why } : {}), ...(unconfirmed ? { unconfirmed: true } : {}) } : null;
    const edge = { moving: moving.key, fixed: fixed.key, matrix: DV.frTranslation(shift), source: "captured", type: "translation", quality };
    const set = this.registry.setEdge(edge, { force });
    if (set && persist) this._persist(moving.key, fixed.key);
    return set;
  }

  // A pane's slice centre (MPR: the plane's origin, already its centre), patient mm.
  _centre(basis) {
    return basis.mode === "mpr" ? basis.origin : DV.plgPatientPointFromPixel(basis, basis.width / 2, basis.height / 2);
  }

  // PUT the pair's current edge (moving -> fixed as it is in the registry); the stored record replaces it.
  _persist(movingKey, fixedKey) {
    const found = this.registry.getEdge(movingKey, fixedKey);
    const m = this.frames.get(movingKey);
    const f = this.frames.get(fixedKey);
    if (!found || !m || !f) return Promise.resolve(null);
    const { edge, matrix } = found;
    const previous = this.records.get(DV.frPairKey(movingKey, fixedKey)) || null;
    const body = {
      fixed: { studyUid: f.studyUid, seriesUid: f.seriesUid || null, forUid: fixedKey },
      moving: { studyUid: m.studyUid, seriesUid: m.seriesUid || null, forUid: movingKey },
      matrix: matrix.map((v) => Math.round(v * 1e6) / 1e6),
      type: DV.frRotationAngleDeg(matrix) > 1e-3 ? "rigid" : "translation",
      source: edge.source === "dicom-reg" ? "manual" : edge.source,
      ...(edge.quality ? { quality: frCleanQuality(edge.quality) } : {}),
      ...(previous && previous.version ? { version: previous.version } : {}),
    };
    if (body.type === "translation") body.matrix = DV.frTranslation(DV.frTranslationOf(body.matrix));
    return this.api.save(body).then((res) => {
      if (res.status === 200 && res.body) {
        this._adoptRecord(res.body, { force: true, known: edge.quality });
        return res.body;
      }
      if (this._showTheirs(res)) return null;
      this.setStatus(res.status === 0 ? t("Could not reach the server: the registration was not saved.") : t("The registration could not be saved."));
      return null;
    });
  }

  // Another record of the pair is stored than the one the reader had: it is shown, with a line saying so.
  _showTheirs(res) {
    const theirs = res.status === 409 && res.body && res.body.registration;
    if (!theirs) return false;
    this._adoptRecord(theirs, { force: true });
    this.setStatus(res.reason || t("This registration was changed by another reader: theirs is shown."));
    return true;
  }

  // The current user's own saved REG: its marker's user is the current user, asked each time (the name can change).
  _isOwn(edge) {
    if (!edge || edge.source !== "dicom-reg" || !edge.meta) return false;
    const me = frCurrentUser();
    return !!(me && edge.meta.user && edge.meta.user === me);
  }

  // The reader changed the pair: its own saved REG no longer stands for it (Save is on again; a re-read keeps the edit).
  _markEdited(movingKey, fixedKey) {
    if (movingKey && fixedKey) this._edited.add(DV.frPairKey(movingKey, fixedKey));
  }

  // ---- Reader actions ----

  // "Save registration to study" is offered. The host's stores.registrations say it themselves, as its config is now.
  get canStoreToStudy() {
    return !!this._studyStore && this._studyStore.canStore !== false;
  }

  menuState(asked) {
    if (!this.link.enabled) return null;
    const panes = this._panes();
    if (!this._volumetric(this._pane(asked, panes))) return null;
    const controller = this._menuPane(asked, panes);
    const pair = this._pairFor(controller, panes, asked);
    const found = pair ? this.registry.getEdge(pair.moving.key, this._readingPane(panes).key) : null;
    const edge = found ? found.edge : null;
    const isPreview = !!(this.preview && pair && this.preview.movingKey === pair.moving.key);
    const busy = !!(pair && this.status.get(pair.pairKey) && this.status.get(pair.pairKey).state === "pending");
    const adjustingHere = !!(this.adjusting && this.adjusting.controller === controller);
    const unconfirmed = frIsUnconfirmed(edge);
    const adjustItem = { id: "adjust", label: adjustingHere ? t("Keep adjustment (Enter)") : unconfirmed ? (controller === asked ? t("Align by scrolling (scroll this pane to the same anatomy)…") : t("Align by scrolling (scroll the other pane to the same anatomy)…")) : t("Adjust registration…"), disabled: !pair };
    const items = [];
    if (unconfirmed) items.push(adjustItem);
    items.push({ id: "capture", label: t("Re-sync here (these positions match)"), disabled: !pair });
    if (!unconfirmed) items.push(adjustItem);
    if (adjustingHere) items.push({ id: "cancel-adjust", label: t("Cancel adjustment (Esc)"), disabled: false });
    // A source without `register` (a host's storage) registers nothing: Adjust and Re-sync are what is left.
    const registers = this._sourceCan("register");
    items.push({ id: "auto", label: t("Register automatically"), disabled: !pair || busy || !registers || !this._samePatient(pair.fixed, pair.moving) });
    items.push({ id: "rigid", label: t("Rigid registration (6-DOF)"), disabled: !pair || busy || !registers });
    if (isPreview) {
      const concern = this._previewConcern();
      const against = [...(this.preview.label === "poor" ? [t("not recommended")] : []), ...this._previewNotes(concern).map(frNoteText)];
      const refused = concern === FR_FAILURE_NOTES.OTHER_SIDE;
      const anyway = this.preview.label === "poor" || concern;
      items.push({ id: "accept", label: anyway ? t("Accept anyway ({reasons})", { reasons: against.join(", ") }) : t("Accept rigid result (Enter)"), disabled: refused });
      items.push({ id: "reject", label: t("Reject rigid result (Esc)"), disabled: false });
    }
    items.push({ id: "match-plane", label: t("Match plane (MPR)"), disabled: !pair || !found || !(typeof DV.MprController === "undefined" || DV.MprController.isMprAvailable(controller.selectedSeries, (series, sop) => controller.findInstanceMetadataBySop(series, sop))) });
    const own = this._isOwn(edge);
    const storing = !!(pair && this._storing.has(pair.pairKey));
    items.push({ id: "reset", label: t("Reset registration"), disabled: !edge || (edge.source === "dicom-reg" && !own) });
    if (this.canStoreToStudy) {
      items.push({ id: "save", label: own ? t("Registration saved to study") : t("Save registration to study"), disabled: !edge || edge.source === "dicom-reg" || edge.provisional || unconfirmed || storing });
    }
    items.push({ separator: true });
    items.push({ id: "scanner", label: t("Use scanner coordinates"), checkable: true, checked: !!this.registry.useScannerCoordinates, disabled: false });
    return { items };
  }

  // End whatever registration interaction is active before another one starts: an adjustment is cancelled,
  // a preview rejected (unless keepPreview: Match plane), a pending rigid run's result no longer wanted.
  _endInteraction({ keepPreview = false } = {}) {
    if (this.adjusting) this.cancelAdjust({ quiet: true });
    if (this.preview && !keepPreview) this.rejectRigid({ quiet: true });
    if (!keepPreview) this._dropRigid();
  }

  perform(id, asked) {
    const panes = this._panes();
    const controller = this._menuPane(asked, panes);
    const pair = this._pairFor(controller, panes, asked);
    if (id === "scanner") {
      this._endInteraction();
      return this.setScannerCoordinates(!this.registry.useScannerCoordinates);
    }
    if (id === "accept") return this.acceptRigid({ anyway: true });
    if (id === "reject") return this.rejectRigid();
    if (id === "cancel-adjust") return this.cancelAdjust();
    if (!pair) return null;
    const reading = this._readingPane(panes);
    if (id === "adjust") return this.adjusting && this.adjusting.controller === controller ? this.commitAdjust() : this.startAdjust(controller, asked);
    if (id === "match-plane") {
      this._endInteraction({ keepPreview: true });
      return this.matchPlane(controller, asked);
    }
    if (id === "save") return this.saveToStudy(controller);
    if ((id === "auto" || id === "rigid") && !this._sourceCan("register")) {
      this.setStatus(t("These studies can't be registered here. Use Adjust registration, or Re-sync here."));
      return null;
    }
    if (id === "auto" && !this._samePatient(pair.fixed, pair.moving)) {
      this.setStatus(t("The two studies aren't provably of the same patient (Patient ID and birth date): nothing registers them automatically. Use Rigid registration or Adjust registration."));
      return null;
    }
    this._endInteraction();
    this._dropAuto(pair.pairKey);
    if (id === "capture") {
      const fresh = this._panes();
      const p = this._pairFor(controller, fresh, asked);
      if (!p) return null;
      if (this._capture(p.moving, p.fixed, { force: true, persist: true })) this._markEdited(p.moving.key, this._readingPane(fresh).key);
      this.setStatus(t("Registration captured: these positions are taken as the same anatomy."));
      return null;
    }
    if (id === "auto") {
      this.status.delete(pair.pairKey);
      return this._autoRegister(pair.fixed, pair.moving, { force: true });
    }
    if (id === "rigid") return this.runRigid(controller, asked);
    if (id === "reset") return this.reset(pair, reading);
    return null;
  }

  setScannerCoordinates(on) {
    this.registry.useScannerCoordinates = !!on;
    if (typeof $ !== "undefined") $("#link-scanner-checkbox").prop("checked", !!on); // eslint-disable-line no-undef
    this.registry._changed();
    return null;
  }

  // Adjust mode: from the current transform (a capture when there is none). Ends a preview or a pending rigid
  // run first.
  startAdjust(controller, asked = null) {
    this._endInteraction();
    const panes = this._panes();
    const pair = this._pairFor(controller, panes, asked);
    if (!pair) return null;
    const readingKey = this._readingPane(panes).key;
    this._dropAuto(pair.pairKey);
    // Unconfirmed until Enter: Esc leaves the pair not aligned.
    if (!this.registry.getEdge(pair.moving.key, readingKey)) this._capture(pair.moving, pair.fixed, { force: true, unconfirmed: true });
    const before = this.registry.getEdge(pair.moving.key, readingKey);
    this.adjusting = { controller, reference: pair.fixed.controller, movingKey: pair.moving.key, fixedKey: readingKey, before: before ? { ...before.edge } : null };
    // The keys that scroll go to the active pane, and it is this one that is to move.
    const at = (this.grid.controllers || []).indexOf(controller);
    if (at >= 0 && typeof this.grid.setActiveIndex === "function") this.grid.setActiveIndex(at);
    this.setStatus(t("Adjust registration: scroll this pane (only this one moves) until it shows the same anatomy as the current study; arrow keys move it sideways, Shift+Up/Down up and down. Enter keeps, Esc cancels."));
    this._renderAll();
    return null;
  }

  _adjustMatrix(fn) {
    const a = this.adjusting;
    const found = this.registry.getEdge(a.movingKey, a.fixedKey);
    if (!found) return;
    const matrix = fn(found.matrix);
    if (!matrix) return;
    // A reader's adjustment: no longer an automatic result or an unconfirmed capture.
    this.registry.setEdge({ ...found.edge, moving: a.movingKey, fixed: a.fixedKey, matrix, source: "manual", quality: null, provisional: true, stored: false, meta: found.edge.meta }, { force: true });
  }

  // This pane scrolled: keep the reference pane where it is and move the offset so that this pane's new slice lies on
  // the reference plane (only the component along the reference plane's normal changes).
  interceptInteraction(controller, kind) {
    if (!this.adjusting || this.adjusting.controller !== controller) return false;
    if (kind !== "scroll" && kind !== "mpr-scroll") return kind === "crosshair-click";
    const panes = this._panes();
    const p = this._pane(controller, panes);
    const { reference, fixedKey } = this.adjusting;
    const ref = panes.find((one) => one.controller === reference && one.key === fixedKey && this._volumetric(one)) || this._bestPaneOfFrame(panes, fixedKey, p);
    if (!p || !p.basis || p.key !== this.adjusting.movingKey || !ref || !ref.basis) return true;
    this._adjustMatrix((matrix) => {
      const centre = p.basis.mode === "mpr" ? p.basis.origin : DV.plgPatientPointFromPixel(p.basis, p.basis.width / 2, p.basis.height / 2);
      const mapped = DV.frApplyPoint(matrix, centre);
      const delta = DV.mprDot(DV.mprSub(ref.basis.origin, mapped), ref.basis.normal);
      return DV.frMultiply(DV.frTranslation(DV.mprScale(ref.basis.normal, delta)), matrix);
    });
    return true;
  }

  nudge(direction, mm) {
    if (!this.adjusting) return;
    const p = this._pane(this.adjusting.controller);
    if (!p || !p.basis) return;
    const axis = direction === "row" ? p.basis.rowDir : p.basis.colDir;
    this._adjustMatrix((matrix) => DV.frMultiply(DV.frTranslation(DV.mprScale(DV.frApplyDirection(matrix, axis), mm)), matrix));
  }

  commitAdjust() {
    const a = this.adjusting;
    if (!a) return null;
    this.adjusting = null;
    const found = this.registry.getEdge(a.movingKey, a.fixedKey);
    // Enter on an unconfirmed capture the reader did not move: they confirm these positions match (a Re-sync).
    const confirmed = found && frIsUnconfirmed(found.edge) ? { quality: null } : {};
    if (found) this.registry.setEdge({ ...found.edge, ...confirmed, moving: a.movingKey, fixed: a.fixedKey, matrix: found.matrix, provisional: false }, { force: true });
    this._markEdited(a.movingKey, a.fixedKey);
    this.setStatus(t("Registration kept."));
    return this._persist(a.movingKey, a.fixedKey).finally(() => this._renderAll());
  }

  cancelAdjust({ quiet = false } = {}) {
    const a = this.adjusting;
    if (!a) return null;
    this.adjusting = null;
    this._restore(a.movingKey, a.fixedKey, a.before);
    if (!quiet) this.setStatus(t("Adjustment cancelled."));
    this._renderAll();
    return null;
  }

  _restore(movingKey, fixedKey, before) {
    if (before) this.registry.setEdge(before, { force: true });
    else this.registry.removeEdge(movingKey, fixedKey);
  }

  // Keys while adjusting or previewing; -> true when handled (ViewportGrid's shortcut handler asks first). At most one of
  // the two is active; an adjustment is checked first all the same.
  handleKey(event) {
    if (this.adjusting) {
      const step = event.shiftKey ? 5 : 1;
      if (event.key === "Enter") { this.commitAdjust(); return true; }
      if (event.key === "Escape") { this.cancelAdjust(); return true; }
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        this.nudge("row", event.key === "ArrowRight" ? step : -step);
        return true;
      }
      if (event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        this.nudge("col", event.key === "ArrowDown" ? 1 : -1);
        return true;
      }
      return false;
    }
    if (this.preview) {
      if (event.key === "Enter") { this.acceptRigid(); return true; }
      if (event.key === "Escape") { this.rejectRigid(); return true; }
      return false;
    }
    return false;
  }

  // Rigid 6-DOF, a preview until accepted. Seeded by the current transform only when that is one a reader
  // or the server stands behind: never an unconfirmed capture (from 6-15 cm off, or from the wrong side of a
  // partial overlap, the optimiser lands in a wrong minimum; the server then has its own starts).
  runRigid(controller, menuOf = null) {
    this._endInteraction();
    const panes = this._panes();
    const pair = this._pairFor(controller, panes, menuOf);
    if (!pair) return Promise.resolve(null);
    const sides = this._sides(pair.fixed, pair.moving);
    if (sides === "other") {
      this.setStatus(t("Rigid registration: the two series state different sides of the body, so they are not registered. To align them all the same: Registration > Adjust registration."));
      return Promise.resolve(null);
    }
    const series = frSeriesNames(pair.fixed, pair.moving);
    const readingKey = this._readingPane(panes).key;
    const current = this.registry.getEdge(pair.moving.key, readingKey);
    const seed = current && !frIsUnconfirmed(current.edge) && !current.edge.provisional ? current.matrix : null;
    const run = { pairKey: pair.pairKey, movingKey: pair.moving.key, fixedKey: readingKey, requestId: null };
    const askedOf = { pair: this._seriesPair(pair.fixed, pair.moving), sides, onePatient: this._samePatient(pair.fixed, pair.moving) };
    this._rigidRun = run;
    this._remember(run);
    this.status.set(pair.pairKey, { state: "pending", kind: "rigid" });
    this._renderAll();
    this.setStatus(t("Rigid registration running…"));
    const asked = this.request("studies.register", {
      studyInstanceUID: pair.fixed.descriptor.studyInstanceUID,
      fixed: { studyInstanceUID: pair.fixed.descriptor.studyInstanceUID, seriesInstanceUID: pair.fixed.descriptor.seriesInstanceUID },
      moving: { studyInstanceUID: pair.moving.descriptor.studyInstanceUID, seriesInstanceUID: pair.moving.descriptor.seriesInstanceUID },
      mode: "rigid",
      ...(sides === "same" ? { sameSide: true } : {}),
      ...(sides === "midline" ? { midline: true } : {}),
      ...(seed ? { initialMatrix: seed } : {}),
      priority: "texture",
    });
    run.requestId = (asked && asked.requestId) || null;
    return Promise.resolve(asked).then((result) => {
      this._dropRuns(this._panes());
      if (this._rigidRun !== run) return; // superseded: the reader started something else meanwhile
      this._rigidRun = null;
      if (!result || !DV.frIsMatrix(result.matrix)) throw new Error("no result");
      const now = this.registry.getEdge(pair.moving.key, readingKey);
      const before = now ? { ...now.edge } : null;
      const label = frRigidLabel(result);
      // What the two series were made of when the result came: a source runs it again when an image of them changes meanwhile.
      this.preview = { movingKey: pair.moving.key, fixedKey: readingKey, before, result, label, asked: { ...askedOf, content: this._contentOf(askedOf.pair) } };
      this.registry.setEdge({
        moving: pair.moving.key,
        fixed: readingKey,
        matrix: result.matrix,
        source: "rigid",
        type: "rigid",
        provisional: true,
        quality: { quality: result.quality, label, metric: result.metric, normalizedMetric: result.normalizedMetric, engine: result.engine || "dcmnorm", consistent: !!result.consistent, ...(result.qualityNote ? { note: result.qualityNote } : {}), ...(result.sideNote ? { side: result.sideNote } : {}), ...frCheckedOn(result, series) },
      }, { force: true });
      this.status.set(pair.pairKey, { state: "done", kind: "rigid" });
      const fixedPane = this._bestPaneOfFrame(this._panes(), readingKey, pair.moving) || pair.fixed;
      const described = frDescribeTransform(result.matrix, fixedPane.basis ? this._centre(fixedPane.basis) : null);
      const notes = frNotes({ note: result.qualityNote, side: result.sideNote }).map(frNoteText);
      this.setStatus(label === "poor"
        ? (notes.length
          ? t("Rigid registration: poor, not recommended ({notes}): {shift}. Esc rejects it; Registration > Accept anyway keeps it. To align by hand: Registration > Adjust registration.", { notes: notes.join("; "), shift: described })
          : t("Rigid registration: poor, not recommended: {shift}. Esc rejects it; Registration > Accept anyway keeps it. To align by hand: Registration > Adjust registration.", { shift: described }))
        : t("Rigid registration: {quality} ({shift}). Check it (Match plane shows the same oblique plane), then Enter accepts, Esc rejects.", { quality: [frQualityText(label), ...notes].join(", "), shift: described }));
    }).catch((error) => {
      if (this._rigidRun !== run) return; // superseded
      this._rigidRun = null;
      if (this.status.get(pair.pairKey) && this.status.get(pair.pairKey).kind === "rigid") this.status.set(pair.pairKey, { state: "done", kind: "rigid" });
      this.setStatus(error && error.code === "REGISTRATION_NO_OVERLAP"
        ? t("Rigid registration: the two series do not overlap.")
        : t("Rigid registration failed: {reason}", { reason: (error && error.message) || t("unknown error") }));
    }).finally(() => this._renderAll());
  }

  // Enter, or the menu's Accept. Enter does not accept a poor result, nor one whose patient or side was corrected since: it says
  // why; the menu's "Accept anyway" (anyway) does. Two series that state different sides by now aren't accepted at all, as none
  // is asked for (runRigid).
  acceptRigid({ anyway = false } = {}) {
    if (this._dropStalePreview()) return null;
    const preview = this.preview;
    if (!preview) return null;
    const concern = this._previewConcern();
    const refused = concern === FR_FAILURE_NOTES.OTHER_SIDE;
    if (refused || ((preview.label === "poor" || concern) && !anyway)) {
      const notes = this._previewNotes(concern).map(frNoteText);
      const poor = preview.label === "poor";
      this.setStatus(refused
        ? t("The two series state different sides of the body now, so this rigid result can't be accepted. Esc rejects it. To align them all the same: Registration > Adjust registration.")
        : notes.length
          ? (poor ? t("This rigid result is poor and not recommended ({notes}). Esc rejects it; Registration > Accept anyway keeps it.", { notes: notes.join("; ") })
            : t("This rigid result is not accepted with Enter ({notes}). Esc rejects it; Registration > Accept anyway keeps it.", { notes: notes.join("; ") }))
          : poor ? t("This rigid result is poor and not recommended. Esc rejects it; Registration > Accept anyway keeps it.")
            : t("This rigid result is not accepted with Enter. Esc rejects it; Registration > Accept anyway keeps it."));
      this._renderAll();
      return null;
    }
    this.preview = null;
    const found = this.registry.getEdge(preview.movingKey, preview.fixedKey);
    if (found) this.registry.setEdge({ ...found.edge, moving: preview.movingKey, fixed: preview.fixedKey, matrix: found.matrix, provisional: false }, { force: true });
    this._markEdited(preview.movingKey, preview.fixedKey);
    this.setStatus(t("Rigid registration accepted."));
    return this._persist(preview.movingKey, preview.fixedKey).finally(() => this._renderAll());
  }

  rejectRigid({ quiet = false } = {}) {
    const preview = this.preview;
    if (!preview) return null;
    this.preview = null;
    this._restore(preview.movingKey, preview.fixedKey, preview.before);
    this.setStatus(quiet ? t("The rigid result was not kept.") : t("Rigid registration rejected."));
    this._renderAll();
    return null;
  }

  // MPR this pane through the reference pane's plane, mapped into this pane's frame.
  async matchPlane(controller, asked = null) {
    const panes = this._panes();
    const pair = this._pairFor(controller, panes, asked);
    if (!pair) return false;
    const relation = DV.plgPanesComparable(pair.fixed.descriptor, pair.moving.descriptor, this.registry);
    if (relation.mode !== "position" || !pair.fixed.basis) return false;
    const b = pair.fixed.basis;
    const centre = b.mode === "mpr" ? b.origin : DV.plgPatientPointFromPixel(b, b.width / 2, b.height / 2);
    const plane = {
      origin: DV.frApplyPoint(relation.matrix, centre),
      rowDir: DV.frApplyDirection(relation.matrix, b.rowDir),
      colDir: DV.frApplyDirection(relation.matrix, b.colDir),
    };
    if (!(controller.mprController && controller.mprController.active)) {
      if (typeof controller.activateMpr !== "function") return false;
      await controller.activateMpr("axial");
      const p = this._pane(controller);
      if (!p || p.key !== pair.moving.key) return false; // another series meanwhile
    }
    if (!controller.mprController || !controller.mprController.active) return false;
    const done = controller.mprController.setPlane(plane);
    this.link.refreshOverlays();
    return done;
  }

  reset(pair, reading) {
    const record = this.records.get(pair.pairKey);
    // Nothing registers the pair again until the stored record is gone.
    this.status.set(pair.pairKey, { state: "resetting", kind: "auto" });
    this.records.delete(pair.pairKey);
    this.registry.removeEdge(pair.moving.key, reading.key);
    this._markEdited(pair.moving.key, reading.key);
    const done = record && record.id ? this.api.remove(record.id) : Promise.resolve({ status: 204 });
    return done.then((res) => {
      if (this._closed) return;
      if (!this._showTheirs(res) && res.status !== 204 && res.status !== 404) this.setStatus(t("The stored registration could not be removed."));
      this.status.delete(pair.pairKey);
      this.link.refreshOverlays();
    });
  }

  // "Save registration to study": store the pair first when needed, then the REG through the sink. One store per pair at
  // a time. Through the session's sink the saved REG joins the study and is read back as the pair's (own) edge.
  async saveToStudy(controller) {
    const panes = this._panes();
    const pair = this._pairFor(controller, panes);
    if (!pair || this._storing.has(pair.pairKey)) return null;
    const readingKey = this._readingPane(panes).key;
    const found = this.registry.getEdge(pair.moving.key, readingKey);
    if (!found || found.edge.source === "dicom-reg") return null;
    this._storing.add(pair.pairKey);
    // Its REG joins the study before this is done: held back until then, also one that nobody edited (an automatic one), or it would
    // have been read already when the pair's own is to be read again.
    const held = this._sinkStore && !this._edited.has(pair.pairKey);
    if (held) this._edited.add(pair.pairKey);
    try {
      return await this._storeToStudy(pair, panes, readingKey, found);
    } finally {
      if (held) this._edited.delete(pair.pairKey);
      this._storing.delete(pair.pairKey);
      this._renderAll();
    }
  }

  async _storeToStudy(pair, panes, readingKey, found) {
    const instances = (p) => DV.getSeriesImageInstances(p.controller.selectedSeries || { instances: [] }).map((image) => {
      const md = p.controller.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID) || {};
      return { sopClassUid: DV.plgText(md.SOPClassUID), sopInstanceUid: image.sopInstanceUID };
    }).filter((i) => i.sopClassUid && i.sopInstanceUid);
    const fixedPane = this._bestPaneOfFrame(panes, readingKey, pair.moving) || pair.fixed;
    // Before the wait: the panes may show other series after it.
    const [fixedInstances, movingInstances] = [instances(fixedPane), instances(pair.moving)];
    const known = this.records.get(DV.frPairKey(pair.moving.key, readingKey));
    const record = found.edge.stored && known ? known : await this._persist(pair.moving.key, readingKey);
    if (!record || !record.id || this._closed) return null;
    const seq = frStudySaveStatusSeq();
    const res = await this.api.store(record.id, { version: record.version, fixedInstances, movingInstances });
    if (this._closed) return res;
    if (this._showTheirs(res)) return res;
    // The host has the pair's record since, whatever came of the study: from now on that is the one.
    if (res.record) this._adoptRecord(res.record, { force: true, known: found.edge.quality });
    if (res.status === 200 && res.body) {
      this._adoptRecord(res.body, { force: true, known: found.edge.quality });
      if (this._sinkStore) {
        // Saved: the pair's own REG stands for it again; the study's REG objects are read again to show it.
        this._edited.delete(pair.pairKey);
        this._regStudies.clear();
        this._readDicomRegistrations(this._panes());
      }
      this.setStatus(this._storedText());
    } else if (res.reason) {
      this.setStatus(res.reason);
    } else if (res.status === 422) {
      this.setStatus(t("This registration cannot be saved to the study: a series without a frame of reference."));
    } else if (res.status === 403) {
      this.setStatus(t("You do not have permission to save to the study."));
    } else if (!(this._sinkStore && frStudySaveStatusSeq() !== seq)) {
      // Through the sink the save controller said why during this store (a refusal, a failure with Download instead): kept.
      this.setStatus(t("The registration could not be saved to the study."));
    }
    return res;
  }

  // The status line after a REG was stored, by where it went.
  _storedText() {
    if (!this._sinkStore) return t("Saving the registration to the study: a REG object is on its way to the archive.");
    const sink = frRegSink();
    const kind = sink && sink.kind;
    if (kind === "directory") return t("Registration saved to the study's folder as a DICOM REG object.");
    if (kind === "download") return t("Registration downloaded as a DICOM REG object: add it to the study folder to keep it with the study.");
    if (frStudySaveQueued()) return t("Saving the registration to the study as a DICOM REG object...");
    return t("Registration saved to the study as a DICOM REG object.");
  }

  // ---- For fusion ----

  // The transform a fusion overlay needs: patient LPS of `overlay`'s frame -> `base`'s frame (the matrix to sample the
  // overlay volume at, for each point of the base plane: p_overlay = inverse(matrix) * p_base), with the sources it was
  // composed from. Identity for one frame (a PET on its own CT), null when the two panes are not linked (unregistered,
  // another patient, a breast image). Honours "Use scanner coordinates" like the linking does.
  // `unconfirmed`: an edge on the path nobody stands behind - an unconfirmed capture-on-link (HUD "Not
  // aligned", `unconfirmedKind: "capture"`) or a rigid result still in preview (`"preview"`). Fusion draws nothing over
  // it. A reader's adjustment in progress (manual, provisional) is not: the overlay follows it while they align.
  fusionTransform(baseController, overlayController) {
    const base = DV.plgPaneLinkDescriptor(baseController);
    const overlay = DV.plgPaneLinkDescriptor(overlayController);
    const relation = DV.plgPanesComparable(overlay, base, this.registry);
    if (relation.mode !== "position" || !relation.matrix) return null;
    const edges = relation.edges || [];
    const capture = edges.some(frIsUnconfirmed);
    const preview = edges.some((edge) => edge.provisional && edge.source === "rigid");
    return {
      matrix: relation.matrix,
      inverse: DV.frInvert(relation.matrix),
      reason: relation.reason,
      sources: edges.map((edge) => edge.source),
      // The REG of each step on the way, or null for one that isn't saved in a study.
      objects: edges.map(({ source, meta }) => (source === "dicom-reg" && meta && meta.sopInstanceUid
        ? { study: meta.studyUid, series: meta.seriesUid, sop: meta.sopInstanceUid, sopClass: meta.deformable ? "1.2.840.10008.5.1.4.1.1.66.3" : "1.2.840.10008.5.1.4.1.1.66.1" } : null)),
      provisional: edges.some((edge) => edge.provisional),
      unconfirmed: capture || preview,
      unconfirmedKind: capture ? "capture" : preview ? "preview" : null,
    };
  }

  // ---- HUD ----

  // Whether a pane's image lies outside the part that a registration on its way to the reading frame was checked on
  // (frCheckedOn), or shows the other side of the body than every reading pane. The transform holds there; a small rotation adds
  // up farther away.
  _outsideChecked(p, reading, found, panes) {
    const checked = found.edges.filter((edge) => edge.quality && edge.quality.checked);
    if (!checked.length && found.edges[0].source !== "auto") return false;
    const facing = panes.filter((other) => other.key === reading.key && this._volumetric(other));
    if (facing.every((other) => this._sides(other, p) === "other")) return true;
    return checked.some((edge) => {
      const there = this.registry.transform(p.key, edge.fixed);
      return !there || frImageMissesBox(p.basis, there.matrix, edge.quality.checked);
    });
  }

  // The line of a pane that isn't in the reading frame: what it is linked by. A pair whose patient isn't confirmed says so
  // whatever that is.
  hudFor(controller, panes = this._panes()) {
    const hud = this._lineFor(controller, panes);
    const [p, reading] = [this._pane(controller, panes), this._readingPane(panes)];
    if (!hud || !reading || p.key === reading.key || this._samePatient(reading, p)) return hud;
    const { text, title, tone } = hud;
    const patient = frNoteText(FR_FAILURE_NOTES.PATIENT);
    return {
      text: text.includes(patient) ? text : `${text} · ${patient}`,
      title: [title, t("The two studies aren't provably of the same patient: that takes a Patient ID and a birth date that are the same in both and don't only stand for \"unknown\"")].filter(Boolean).map((part) => part.replace(/\.$/, "")).join(". "),
      tone: tone === "edit" ? tone : "warn",
    };
  }

  _lineFor(controller, panes) {
    if (!this.link.enabled) return null;
    const p = this._pane(controller, panes);
    if (!this._volumetric(p)) return null;
    const reading = this._readingPane(panes);
    let outside = controller._linkOutOfRange ? ` · ${t("outside this series")}` : "";
    if (!reading || p.key === reading.key) return outside ? { text: outside.slice(3), title: t("The linked position lies outside this series"), tone: "warn" } : null;
    const differentStudy = p.descriptor.studyInstanceUID !== reading.descriptor.studyInstanceUID;
    if (this.registry.useScannerCoordinates && differentStudy) {
      return { text: `${t("Scanner coordinates")}${outside}`, title: t("Linked by raw scanner coordinates: the studies are not registered (Link > Use scanner coordinates)"), tone: "warn" };
    }
    const at = reading.basis ? this._centre(reading.basis) : null;
    if (this.adjusting && this.adjusting.controller === controller) {
      const found = this.registry.getEdge(this.adjusting.movingKey, this.adjusting.fixedKey);
      const described = found ? frDescribeTransform(found.matrix, at) : "Δ +0.0, +0.0, +0.0 mm";
      return { text: t("Adjust · Enter keep · Esc cancel · scroll to the same anatomy · {shift}", { shift: described }), title: t("Scroll this pane (only this one moves) until it shows the same anatomy as the current study; the arrow keys move it sideways, Shift+Up/Down up and down (Shift+Left/Right: 5 mm). Enter keeps it (saved), Esc puts back what was there."), tone: "edit" };
    }
    const found = this.registry.transform(p.key, reading.key);
    const status = this.status.get(DV.frPairKey(p.key, reading.key));
    if (status && status.state === "pending") return { text: status.kind === "rigid" ? t("Registering (rigid)…") : t("Registering…"), title: t("Registering this series to the current study"), tone: "info" };
    if (found) {
      const edge = found.edges[0];
      const q = edge.quality || {};
      const described = frDescribeTransform(found.matrix, at);
      const unchecked = !outside && this._outsideChecked(p, reading, found, panes);
      if (unchecked) outside = ` · ${t("outside the part that was checked")}`;
      if (this.preview && this.preview.movingKey === p.key && edge.provisional && edge.source === "rigid") {
        const poor = this.preview.label === "poor";
        const concern = this._previewConcern();
        const refused = concern === FR_FAILURE_NOTES.OTHER_SIDE;
        const notes = frNotes(q).map(frNoteText);
        const result = [frQualityText(this.preview.label), ...(notes.length ? [`(${notes.join("; ")})`] : [])].join(" ");
        return {
          text: [t("Rigid preview"), poor ? t("poor, not recommended") : frQualityText(this.preview.label), ...this._previewNotes(concern).map(frNoteText), ...(poor || concern ? [] : [t("Enter accept")]), t("Esc reject"), described].join(" · ") + outside,
          title: [
            q.consistent ? t("Rigid registration result, not kept yet: {result}, confirmed from other starts", { result }) : t("Rigid registration result, not kept yet: {result}", { result }),
            ...(concern ? [refused ? t("The files were corrected since it was asked for: the two series state different sides of the body, so it can't be accepted")
              : t("The files were corrected since it was asked for: {note}", { note: frNoteText(concern) })] : []),
            refused ? t("Esc rejects it; or align it by hand with Adjust registration")
              : poor || concern ? t("Not recommended: Esc rejects it; Registration > Accept anyway keeps it; or align it by hand with Adjust registration") : t("Match plane shows the same oblique plane to check it. Enter accepts (saved), Esc rejects"),
          ].join(". "),
          tone: poor || concern || q.side ? "warn" : "edit",
        };
      }
      if (frIsUnconfirmed(edge)) {
        const said = FR_SAID_NOTES.has(q.note) ? frNoteText(q.note) : "";
        const note = q.note ? frNoteText(q.note) : t("no confident match");
        const why = q.note === FR_FAILURE_NOTES.OTHER_SIDE ? t("the two series state different sides of the body")
          : q.note === FR_FAILURE_NOTES.REGISTRATION_SIDE_UNKNOWN ? t("the files don't say which side of the body they show, and the images can't tell")
            : q.why ? `${note}: ${q.why}` : note;
        const how = t("Not registered automatically ({why}): linked at the positions the two panes showed, which may be different anatomy. Click here > Align by scrolling: scroll this pane until it shows the same anatomy as the current study, then Enter. If they already show the same anatomy: Re-sync here.", { why });
        return {
          text: (said ? t("Not aligned · {note} · click to align", { note: said }) : t("Not aligned · click to align")) + outside,
          title: q.note === FR_FAILURE_NOTES.REGISTRATION_SIDE_UNKNOWN ? `${how} ${t("Rigid registration there registers them all the same: check the side.")}` : how,
          tone: "warn",
        };
      }
      const own = this._isOwn(edge);
      // A kept one (the automatic one is run again, a preview goes) isn't vouched for once its images changed: the reader decides.
      const changed = found.edges.filter((e) => e.source !== "auto" && !e.provisional).map((e) => this._imagesChanged(e, p, reading)).some(Boolean);
      const source = own ? t("saved REG") : frSourceText(edge.source);
      const parts = [edge.provisional ? t("Registered: {source} (preview)", { source }) : t("Registered: {source}", { source })];
      parts.push(described);
      if (q.label && !changed) parts.push(frQualityText(q.label));
      parts.push(...frNotes(q).map(frNoteText));
      if (changed) parts.push(t("images changed since"));
      const title = [];
      if (changed) title.push(t("An image of one of these series was replaced or removed since this registration was made: check it, or register them again (Registration > Rigid registration, or Adjust registration)"));
      if (own) title.push(t("The registration you saved to the study (a DICOM REG object). Adjusting it, Re-sync or an accepted rigid result lets you save a new one in its place"));
      else if (edge.source === "dicom-reg") title.push(frDicomRegText(edge.meta || {}));
      else if (edge.stored && edge.meta) {
        const by = { source: frSourceText(edge.source), user: edge.meta.updatedBy || edge.meta.createdBy || t("a reader") };
        title.push(edge.meta.updatedAt ? t("Stored {source} registration by {user} on {date}", { ...by, date: String(edge.meta.updatedAt).slice(0, 10) }) : t("Stored {source} registration by {user}", by));
      } else if (edge.source === "auto" && q.method === "rigid") {
        const quality = frQualityText(q.label || "fair");
        title.push(q.consistent ? t("Automatic rigid registration ({quality}, confirmed from other starts), not stored", { quality }) : t("Automatic rigid registration ({quality}), not stored", { quality }));
      } else if (edge.source === "auto") title.push(frEstimateText(q));
      else if (edge.source === "captured") title.push(t("Captured: these positions were taken as the same anatomy"));
      const checks = found.edges.map((e) => e.quality && e.quality.checked).filter(Boolean);
      checks.forEach(({ series, mm }) => title.push(series.length === 2
        ? t("Checked on {first} and {second}: both cover the same {mm} mm", { first: series[0], second: series[1], mm })
        : t("Checked on {series}: both cover the same {mm} mm", { series: series.join(" and "), mm })));
      if (unchecked) title.push(t("This image is outside what was checked: compare it with the current one"));
      title.push(t("Δ: how far the prior is shifted at the current pane's level"));
      if (edge.meta && edge.meta.store && edge.meta.store.state) title.push(t("Saved to study: {state}", { state: edge.meta.store.state }));
      if (edge.provisional) title.push(t("Enter accepts, Esc rejects"));
      return { text: parts.join(" · ") + outside, title: title.join(". "), tone: unchecked || changed ? "warn" : edge.provisional ? "edit" : edge.source === "auto" || edge.source === "captured" ? "info" : "ok" };
    }
    if (DV.frRegistrable(reading.descriptor, p.descriptor)) return { text: `${t("Not registered")}${outside}`, title: t("This series is in another frame of reference and is not registered: linked by stack position"), tone: "warn" };
    return outside ? { text: outside.slice(3), title: "", tone: "warn" } : null;
  }

  _renderHud(controller, panes) {
    if (typeof controller.setRegistrationHud === "function") controller.setRegistrationHud(this.hudFor(controller, panes));
  }

  renderHud(controller) {
    this._renderHud(controller, this._panes());
  }

  _renderAll() {
    const panes = this._panes();
    panes.forEach((p) => this._renderHud(p.controller, panes));
  }
}

// The line's tooltip of a registration read from a DICOM REG object in the study: its label (a DICOM value) and whether it is
// deformable.
function frDicomRegText({ label, deformable }) {
  if (label) {
    return deformable ? t("From the DICOM registration object \"{label}\" in the study (deformable: only its rigid part is applied)", { label })
      : t("From the DICOM registration object \"{label}\" in the study", { label });
  }
  return deformable ? t("From the DICOM registration object in the study (deformable: only its rigid part is applied)") : t("From the DICOM registration object in the study");
}

// The line's tooltip of an automatic estimate: its confidence and profiles, when there are.
function frEstimateText(q) {
  const confidence = q.confidence != null ? Number(q.confidence).toFixed(2) : null;
  const profiles = q.profiles ? [].concat(q.profiles).join("/") : null;
  if (confidence != null && profiles) return t("Automatic estimate, confidence {confidence} ({profiles}), not stored", { confidence, profiles });
  if (confidence != null) return t("Automatic estimate, confidence {confidence}, not stored", { confidence });
  if (profiles) return t("Automatic estimate ({profiles}), not stored", { profiles });
  return t("Automatic estimate, not stored");
}

// What the API accepts in `quality`: finite numbers and short strings.
function frCleanQuality(quality) {
  const out = {};
  const map = { confidence: "confidence", quality: "confidence", metric: "metric", normalizedMetric: "normalizedMetric", label: "label", engine: "engine", note: "label" };
  Object.entries(quality || {}).forEach(([k, v]) => {
    const key = map[k];
    if (!key || out[key] !== undefined) return;
    if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
    else if (typeof v === "string" && v) out[key] = v.slice(0, 64);
  });
  return out;
}

if (typeof module === "object" && module.exports) {
  module.exports = { PaneRegistration, frCreateMemoryRegistrationStore, frCleanQuality, frShiftAt, frDescribeTransform, FR_AUTO_MIN_CONFIDENCE };
}

// What other files use.
Object.assign(DV, { PaneRegistration, frCreateMemoryRegistrationStore });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
