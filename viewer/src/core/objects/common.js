// Shared pieces of the object builders (GSPS, KOS, SC, REG, SR): DICOM JSON helpers, the study facts an object copies from
// its source, the base dataset, the private block and the one scanner for the viewer's own objects.
// Every builder emits standard DICOM JSON (PS3.18 F.2: `{"00080016": {"vr": "UI", "Value": [...]}}`, PN as `{Alphabetic}`),
// which encode.js turns into a Part 10 file with dcmnorm's writeJson.

export const SOP_CLASS = Object.freeze({
  COMPREHENSIVE_SR: "1.2.840.10008.5.1.4.1.1.88.33",
  BASIC_TEXT_SR: "1.2.840.10008.5.1.4.1.1.88.11",
  KOS: "1.2.840.10008.5.1.4.1.1.88.59",
  SECONDARY_CAPTURE: "1.2.840.10008.5.1.4.1.1.7",
  GSPS: "1.2.840.10008.5.1.4.1.1.11.1",
  COLOR_PS: "1.2.840.10008.5.1.4.1.1.11.2",
  PSEUDO_COLOR_PS: "1.2.840.10008.5.1.4.1.1.11.3",
  BLENDING_PS: "1.2.840.10008.5.1.4.1.1.11.4",
  ENCAPSULATED_PDF: "1.2.840.10008.5.1.4.1.1.104.1",
  REG: "1.2.840.10008.5.1.4.1.1.66.1",
  SEG: "1.2.840.10008.5.1.4.1.1.66.4",
  SURFACE: "1.2.840.10008.5.1.4.1.1.66.5",
  LABELMAP: "1.2.840.10008.5.1.4.1.1.66.7",
  RTSTRUCT: "1.2.840.10008.5.1.4.1.1.481.3",
  ANN: "1.2.840.10008.5.1.4.1.1.91.1",
  PM: "1.2.840.10008.5.1.4.1.1.30",
});

// One series per object kind of the viewer's own objects.
export const SERIES = Object.freeze({
  measurements: Object.freeze({ number: 9907, description: "Measurements", modality: "PR" }),
  kos: Object.freeze({ number: 9903, description: "Key Images", modality: "KO" }),
  sr: Object.freeze({ number: 9902, description: "Report", modality: "SR" }),
  sc: Object.freeze({ number: 9904, description: "Saved Images", modality: "OT" }),
  pdf: Object.freeze({ number: 9906, description: "Report PDF", modality: "DOC" }),
  reg: Object.freeze({ number: 9908, description: "Registration", modality: "REG" }),
  slideSr: Object.freeze({ number: 9909, description: "Slide Measurements", modality: "SR" }),
  seg: Object.freeze({ number: 9910, description: "Segmentations", modality: "SEG" }),
  rtstruct: Object.freeze({ number: 9911, description: "Structure Sets", modality: "RTSTRUCT" }),
  surface: Object.freeze({ number: 9912, description: "Surface Segmentations", modality: "SEG" }),
  ann: Object.freeze({ number: 9913, description: "Slide Annotations", modality: "ANN" }),
  pm: Object.freeze({ number: 9914, description: "Parametric Maps", modality: "OT" }),
  measurementSr: Object.freeze({ number: 9915, description: "Measurement Report", modality: "SR" }),
  colours: Object.freeze({ number: 9916, description: "Colour Presentation States", modality: "PR" }),
});

// The private block: creator at (0099,0020), so records at (0099,2010) and the supersede marker at (0099,2011).
export const PRIVATE = Object.freeze({ creator: "DCMNORM VIEWER", creatorTag: "00990020", recordsTag: "00992010", markerTag: "00992011" });
export const EQUIPMENT_DEFAULT = Object.freeze({ manufacturer: "dcmnorm", model: "dcmnorm Viewer" });

/** 2.25.<decimal of a random 128-bit value>. */
export function randomUid() {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return `2.25.${n.toString()}`;
}

/** A UID made from `text`: 2.25. and a 128-bit hash of it, the same wherever it is made. */
export function derivedUid(text) {
  const s = String(text);
  const fnv = (seed) => {
    let h = seed;
    for (let i = 0; i < s.length; i += 1) {
      h ^= BigInt(s.charCodeAt(i));
      h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return h;
  };
  const n = (fnv(0xcbf29ce484222325n) << 64n) | fnv(0x84222325cbf29ce4n);
  return `2.25.${n.toString()}`;
}

/**
 * A measurement's Tracking Unique Identifier: the one it was given (a slide's), else one made from where it is and its id, so that
 * it is the same in every save, on every computer, and for measurements that were saved before there was one. Two versions of a
 * measurement (record-versions.js versionId) are the same measurement and have the same.
 */
export function trackingUidOf({ study, series, id, uid }) {
  if (isUid(uid)) return uid;
  return derivedUid(["measurement", study || "", series || "", String(id).replace(/(~v[0-9a-z]+)+$/, "")].join("\n"));
}

// Standard DICOM JSON: a PN value is {Alphabetic: "Family^Given"}.
export const el = (vr, ...values) => ({ vr, Value: vr === "PN" ? values.map((v) => ({ Alphabetic: v })) : values });
export const empty = (vr) => ({ vr });
export const seq = (...items) => (items.length ? { vr: "SQ", Value: items } : { vr: "SQ" });
export const code = (value, scheme, meaning) => ({
  "00080100": el("SH", value),
  "00080102": el("SH", scheme),
  "00080104": el("LO", meaning),
});
export const codeSeq = (value, scheme, meaning) => seq(code(value, scheme, meaning));

const pad = (n, w = 2) => String(n).padStart(w, "0");

// The dates and times we write follow the study's own convention, since the StudyDate/StudyTime we copy are in it and one
// TimezoneOffsetFromUTC (0008,0201) covers every DA/TM/DT of an instance: the source's offset when it has one (copied, and
// our own dates and times written in it), else no offset and our own dates and times in local time (the browser's).
const TZ_TAG = "00080201";
/** A valid TimezoneOffsetFromUTC ("+HHMM" / "-HHMM", -1200..+1400), or "". */
// A malformed value ("0100", "+01:00", "+2500") is treated as absent, not normalised: its meaning is a guess (is "0100"
// east or west of UTC?), and a wrong guess would put every date and time we write hours off under a label that claims to
// be the study's. Absent, our times are local and unlabelled, which a reader can't mistake for the study's offset.
export function tzOffsetOf(v) {
  const x = String(Array.isArray(v) ? v[0] : v === undefined || v === null ? "" : v).trim();
  const m = /^([+-])(\d\d)([0-5]\d)$/.exec(x);
  if (!m) return "";
  const minutes = (Number(m[2]) * 60 + Number(m[3])) * (m[1] === "-" ? -1 : 1);
  return minutes >= -720 && minutes <= 840 ? x : "";
}
/** The study's offset in `facts` (studyFacts keeps the source's TimezoneOffsetFromUTC), or "". */
export const studyTzOf = (facts) => tzOffsetOf(facts && facts.values ? facts.values[TZ_TAG] : "");
// `d`'s calendar fields in `tz` ("+HHMM"), or in local time without one.
function fieldsOf(d, tz) {
  if (tz) {
    const minutes = (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5))) * (tz[0] === "-" ? -1 : 1);
    const t = new Date(d.getTime() + minutes * 60000);
    return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), t.getUTCHours(), t.getUTCMinutes(), t.getUTCSeconds()];
  }
  return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
}
/** DA of `d` in the study's convention (`facts`: its TimezoneOffsetFromUTC, else local time). */
export const daOf = (d, facts) => {
  const [y, mo, day] = fieldsOf(d, studyTzOf(facts));
  return `${pad(y, 4)}${pad(mo)}${pad(day)}`;
};
/** TM of `d` in the study's convention. */
export const tmOf = (d, facts) => {
  const [, , , h, mi, sec] = fieldsOf(d, studyTzOf(facts));
  return `${pad(h)}${pad(mi)}${pad(sec)}`;
};
export const dtOf = (d, facts) => `${daOf(d, facts)}${tmOf(d, facts)}`;

// VR-safe strings: DICOM forbids "\" (the value separator) in single values and control characters outside the text
// VRs; lengths are the VR maxima in characters (we write UTF-8, ISO_IR 192).
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
// Truncates by code point, so an astral character is never split into a lone surrogate.
const clip = (v, max) => Array.from(String(v === undefined || v === null ? "" : v).replace(CONTROLS, " ").replace(/\\/g, "/").trim()).slice(0, max).join("");
export const lo = (v) => clip(v, 64);
export const sh = (v) => clip(v, 16);
export const cs = (v) => clip(v, 16).toUpperCase().replace(/[^A-Z0-9 _]/g, "_");
// ST: keep TAB, LF, FF and CR, drop the other controls (ESC too: ISO_IR 192 has no code extensions); at most 1024
// characters, clipped by code point so a surrogate pair is never split.
// eslint-disable-next-line no-control-regex
export const st = (v) => Array.from(String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/g, " ")).slice(0, 1024).join("");
// UT: keep TAB, LF, FF and CR, drop the other controls, C1 (U+0080-U+009F) too, as st() does.
// eslint-disable-next-line no-control-regex
export const ut = (v) => String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/g, " ");
// PN of a name the viewer writes itself (the user's): one component group of at most 64 characters; "^" separates
// components and is kept.
export const pn = (v) => clip(v, 64).replace(/=/g, "-");

// A value of the flat viewer metadata as one string, the way the index reads a header (dicom.js flat()): several values
// joined by "\", a PN's component groups (Alphabetic=Ideographic=Phonetic) joined by "=" (trailing empty groups dropped).
// A string is taken as it is (dcmnorm's flat readJson already has that form); an array or a DICOM JSON PN object is joined.
function flatValue(v) {
  const one = (x) => {
    if (x === undefined || x === null) return "";
    if (typeof x === "object") return [x.Alphabetic, x.Ideographic, x.Phonetic].map((g) => (g == null ? "" : String(g))).join("=").replace(/=+$/, "");
    return String(x);
  };
  const values = Array.isArray(v) ? v : [v];
  return values.map((x) => one(x).replace(/\0+$/, "").trim()).join("\\").trim();
}

function single(v) {
  const x = Array.isArray(v) ? v[0] : v;
  if (x === undefined || x === null) return "";
  if (typeof x === "object") return x.Alphabetic !== undefined ? String(x.Alphabetic) : "";
  return String(x);
}

// A flat PN ("A^B=C^D=E^F\\G^H") as DICOM JSON values: [{Alphabetic, Ideographic?, Phonetic?}] (empty groups left out).
// `group` maps each component group (identity for the patient's name: copied exactly).
export function pnValues(flatPn, group = (g) => g) {
  return String(flatPn).split("\\").map((value) => {
    const [a, i, p] = value.split("=");
    const out = {};
    if (a) out.Alphabetic = group(a);
    if (i) out.Ideographic = group(i);
    if (p) out.Phonetic = group(p);
    return out;
  });
}

// The patient's identity is what the index files a study under (file-index.js patientKeyOf: PatientID, PatientName and
// IssuerOfPatientID as read): copied exactly, every value and every PN component group, never clipped or rewritten, so
// a saved object is read back under the same patient as its source.
const IDENTITY_TAGS = new Set(["00100010", "00100020", "00100021"]);

// [tag, VR, type] of the patient and study attributes copied to every object. Type 2 ones are written empty when unknown.
const STUDY_TAGS = [
  ["00080020", "DA", 2, "StudyDate"], ["00080030", "TM", 2, "StudyTime"], ["00080050", "SH", 2, "AccessionNumber"],
  ["00080090", "PN", 2, "ReferringPhysicianName"], ["00200010", "SH", 2, "StudyID"], ["00081030", "LO", 3, "StudyDescription"],
];
const PATIENT_TAGS = [
  ["00100010", "PN", 2, "PatientName"], ["00100020", "LO", 2, "PatientID"], ["00100021", "LO", 3, "IssuerOfPatientID"],
  ["00100030", "DA", 2, "PatientBirthDate"], ["00100040", "CS", 2, "PatientSex"],
];

/**
 * The patient and study facts of one source instance's flat viewer metadata: {studyUid, values: {<tag>: string}}.
 * PN values may be a string ("A=B=C" groups) or DICOM JSON `{Alphabetic, Ideographic, Phonetic}`. PNs and the patient's
 * identity (PatientName, PatientID, IssuerOfPatientID) keep every value ("\\"-joined) and every group ("="-joined);
 * the other attributes keep their first value.
 */
export function studyFacts(instanceMetadata) {
  const m = instanceMetadata || {};
  const studyUid = single(m.StudyInstanceUID);
  const values = {};
  for (const [tag, vr, , keyword] of [...STUDY_TAGS, ...PATIENT_TAGS]) values[tag] = IDENTITY_TAGS.has(tag) || vr === "PN" ? flatValue(m[keyword]) : single(m[keyword]);
  // The source's TimezoneOffsetFromUTC: the convention of its StudyDate/StudyTime (and of the dates we write).
  const tz = tzOffsetOf(single(m.TimezoneOffsetFromUTC));
  if (tz) values[TZ_TAG] = tz;
  return { studyUid, values };
}

// Type 1C in the series modules of segmentations, surfaces and slide annotations (there when a procedure step is known, never empty), type 3 in that of contours.
const WITHOUT_STEP = new Set(["SEG", "RTSTRUCT", "ANN"]);

/**
 * The attributes every object shares: SOP Common, Patient, General Study, General Series, General Equipment and the file
 * meta (version, Media Storage SOP class/instance: writeJson does not derive them from the dataset).
 */
export function baseDataset({ facts, sopClass, sopInstanceUid, seriesInstanceUid, series, instanceNumber, now, equipment }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const eq = { ...EQUIPMENT_DEFAULT, ...(equipment || {}) };
  const ds = {
    "00020001": { vr: "OB", InlineBinary: "AAE=" }, // FileMetaInformationVersion 00\01
    "00020002": el("UI", sopClass),
    "00020003": el("UI", sopInstanceUid),
    "00080005": el("CS", "ISO_IR 192"),
    "00080012": el("DA", daOf(now, facts)), // InstanceCreationDate
    "00080013": el("TM", tmOf(now, facts)),
    "00080016": el("UI", sopClass),
    "00080018": el("UI", sopInstanceUid),
    "00080021": el("DA", daOf(now, facts)), // SeriesDate
    "00080031": el("TM", tmOf(now, facts)),
    "00080060": el("CS", series.modality),
    "00080070": el("LO", lo(eq.manufacturer)),
    "0008103E": el("LO", series.description),
    "00081090": el("LO", lo(eq.model)),
    // ReferencedPerformedProcedureStepSequence: type 2 in the series modules of reports and key objects.
    ...(WITHOUT_STEP.has(series.modality) ? {} : { "00081111": empty("SQ") }),
    "0020000D": el("UI", facts.studyUid),
    "0020000E": el("UI", seriesInstanceUid),
    "00200011": el("IS", series.number),
    "00200013": el("IS", instanceNumber),
  };
  // TimezoneOffsetFromUTC only when the source has one (copied); none: local times, as the source's.
  const tz = studyTzOf(facts);
  if (tz) ds[TZ_TAG] = el("SH", tz);
  for (const [tag, vr, type] of [...STUDY_TAGS, ...PATIENT_TAGS]) {
    const v = facts.values[tag];
    if (IDENTITY_TAGS.has(tag)) {
      const id = identityElement(tag, vr, v);
      if (id) ds[tag] = id;
      else if (type === 2) ds[tag] = empty(vr);
    } else if (v) ds[tag] = vr === "PN" ? { vr, Value: pnValues(v, pn) } : el(vr, vr === "LO" ? lo(v) : vr === "SH" ? sh(v) : vr === "CS" ? cs(v) : v);
    else if (type === 2) ds[tag] = empty(vr);
  }
  return ds;
}

// One of the patient's identity attributes copied exactly from the facts' flat value (null when it has none).
function identityElement(tag, vr, v) {
  if (v === undefined || v === null || v === "") return null;
  return vr === "PN" ? { vr, Value: pnValues(v) } : { vr, Value: String(v).split("\\") };
}

/** The patient's identity elements of `facts` (PatientName, PatientID, IssuerOfPatientID), copied exactly: {<tag>: element}. */
export function patientIdentity(facts) {
  const out = {};
  for (const [tag, vr] of PATIENT_TAGS) {
    if (!IDENTITY_TAGS.has(tag)) continue;
    const e = identityElement(tag, vr, facts && facts.values && facts.values[tag]);
    if (e) out[tag] = e;
  }
  return out;
}

/** The private record JSON at (0099,2010), under creator DCMNORM VIEWER. */
export function privateRecords(ds, json) {
  ds[PRIVATE.creatorTag] = el("LO", PRIVATE.creator);
  ds[PRIVATE.recordsTag] = el("UT", JSON.stringify(json));
  return ds;
}

/**
 * (0099,2011): whose object this is and which earlier objects of that user it replaces. JSON {v: 1, user, set: "kos" |
 * "gsps:<image series>" | "slide:<slide series>" | "measurement-report" | ..., supersedes: [SOP Instance UIDs], savedAt, empty?: true (a tombstone: nothing is left),
 * sum?: which version of a segmentation it is (segmentation-part.js)}.
 */
export function privateMarker(ds, { user, set, supersedes, savedAt, empty: isEmpty, sum }) {
  ds[PRIVATE.creatorTag] = el("LO", PRIVATE.creator);
  ds[PRIVATE.markerTag] = el("UT", JSON.stringify({ v: 1, user: String(user || ""), set, supersedes: supersedes || [], savedAt, ...(isEmpty ? { empty: true } : {}), ...(sum ? { sum } : {}) }));
  return ds;
}

/** A ReferencedSOPSequence item (SR IMAGE/COMPOSITE value, KOS IMAGE, Source Image Sequence). */
export function sopRefItem({ sopClass, sop, frames, ps }) {
  const item = { "00081150": el("UI", sopClass), "00081155": el("UI", sop) };
  const fr = [...new Set((frames || []).filter((f) => Number.isInteger(f) && f >= 1))].sort((a, b) => a - b);
  if (fr.length) item["00081160"] = el("IS", ...fr);
  if (ps && ps.sop && ps.sopClass) item["00081199"] = seq({ "00081150": el("UI", ps.sopClass), "00081155": el("UI", ps.sop) });
  return item;
}

/**
 * Hierarchical SOP Instance Reference Macro items grouped by study then series, in first-seen order, one instance once.
 * @param {Array<{study: string, series: string, sop: string, sopClass: string}>} refs
 */
export function evidenceSequence(refs) {
  const studies = new Map();
  for (const r of refs) {
    if (!r || !r.study || !r.series || !r.sop || !r.sopClass) continue;
    if (!studies.has(r.study)) studies.set(r.study, new Map());
    const series = studies.get(r.study);
    if (!series.has(r.series)) series.set(r.series, new Map());
    const inst = series.get(r.series);
    if (!inst.has(r.sop)) inst.set(r.sop, r.sopClass);
  }
  const items = [];
  for (const [studyUid, series] of studies) {
    items.push({
      "0020000D": el("UI", studyUid),
      "00081115": seq(
        ...[...series].map(([seriesUid, inst]) => ({
          "0020000E": el("UI", seriesUid),
          "00081199": seq(...[...inst].map(([sop, sopClass]) => ({ "00081150": el("UI", sopClass), "00081155": el("UI", sop) }))),
        })),
      ),
    });
  }
  return items;
}

const UID_RE = /^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*))*$/;
export const isUid = (v) => typeof v === "string" && v.length <= 64 && UID_RE.test(v);

// SOP classes that are not images (SR/KOS, presentation states, encapsulated documents, raw data, registrations).
const NON_IMAGE_CLASS = [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.88\./, /^1\.2\.840\.10008\.5\.1\.4\.1\.1\.11\./, /^1\.2\.840\.10008\.5\.1\.4\.1\.1\.104\./, /^1\.2\.840\.10008\.5\.1\.4\.1\.1\.66(\.|$)/];
export const isImageClass = (uid) => isUid(uid) && !NON_IMAGE_CLASS.some((re) => re.test(uid));

// ---- the one scanner for the viewer's own objects (every later use goes through these) ----

function privateTags() {
  const t = globalThis.DVPrivateTags;
  if (!t) throw new Error("DVPrivateTags is not loaded");
  return t;
}

function privateJson(instance, element) {
  const text = privateTags().privateText(instance || {}, element);
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The parsed (0099,xx11) marker of a flat instance, or null. */
export function markerOf(instance) {
  const m = privateJson(instance, privateTags().ELEMENT_MARKER);
  return m && m.v === 1 && Array.isArray(m.supersedes) ? m : null;
}

/** The parsed (0099,xx10) record JSON of a flat instance, or null. */
export function recordsOf(instance) {
  const r = privateJson(instance, privateTags().ELEMENT_RECORDS);
  return r && typeof r === "object" && !Array.isArray(r) ? r : null;
}

// "kos" / "gsps:<series>" / "slide:<series>" -> "kos" / "measurements" / "slide".
function kindOfSet(set) {
  const kind = String(set || "").split(":")[0];
  return kind === "gsps" ? "measurements" : kind;
}

function superseded(metadata) {
  const fn = globalThis.DV && globalThis.DV.supersededSopUids;
  if (typeof fn !== "function") throw new Error("supersededSopUids is not loaded");
  return fn(metadata);
}

const instanceNumberOf = (inst) => {
  const n = Number(Array.isArray(inst.InstanceNumber) ? inst.InstanceNumber[0] : inst.InstanceNumber);
  return Number.isFinite(n) ? n : 0;
};

// The scan of one metadata object, kept per object (WeakMap): every instance with a marker of ours, in metadata order,
// the superseded set and latestOwn's answers. Reading every instance's private block is the costly part (a Save-button
// refresh asks several times per keystroke), and the metadata does not change between refreshes: StudyStore replaces
// entry.metadata on a reload (dv:study-metadata-changed), and a change in place of the series list or of a series'
// instance count is seen too (the fingerprint). forgetScan(metadata) drops it.
const scans = new WeakMap();

function fingerprint(metadata) {
  const series = (metadata && metadata.series) || [];
  let print = String(series.length);
  for (const s of series) print += `,${s && s.instances ? s.instances.length : 0}`;
  return print;
}

function scanOf(metadata) {
  if (!metadata || typeof metadata !== "object") return { marked: [], memo: new Map(), hidden: null, metadata };
  const print = fingerprint(metadata);
  const cached = scans.get(metadata);
  if (cached && cached.print === print && cached.seriesRef === metadata.series) return cached;
  const scan = { print, seriesRef: metadata.series, marked: [], memo: new Map(), hidden: null, metadata };
  for (const series of metadata.series || []) {
    for (const instance of (series && series.instances) || []) {
      const sop = instance && instance.SOPInstanceUID;
      if (!sop) continue;
      const marker = markerOf(instance);
      if (marker) scan.marked.push({ sop, series: series.SeriesInstanceUID, instance, marker });
    }
  }
  scans.set(metadata, scan);
  return scan;
}

/** Drops the cached scan of `metadata` (the next latestOwn / seriesUidFor reads it again). */
export function forgetScan(metadata) {
  if (metadata && typeof metadata === "object") scans.delete(metadata);
}

/**
 * Every own object of the newest save of each set whose name starts with `setPrefix`: [{sop, series, set, instance,
 * marker, records}]. "Own": the marker's user equals `user` (lower-case). Newest: among those in force (ownInForce), the
 * greatest marker savedAt, ties by the greater InstanceNumber. One save can write several objects of a set (a series split
 * into presentation groups): every object with the newest one's savedAt and records saveId is returned (objects without a
 * saveId are never grouped).
 * Answers are kept with the metadata's scan: the same call on unchanged metadata reads nothing again.
 */
export function latestOwn(metadata, user, setPrefix) {
  return remembered(metadata, `latest\n${setPrefix}`, user, (scan, me) => newestOf(inForceOf(scan, me, String(setPrefix))));
}

/**
 * Every own object in force of the sets whose name starts with `setPrefix`, as latestOwn gives them, in metadata order. In force:
 * no object of the same person names it as superseded, whatever the times say (a computer's clock may go back, and two differ), and
 * it isn't a tombstone. Several saves of one set are in force together when they were made without knowing of each other.
 */
export function ownInForce(metadata, user, setPrefix) {
  return remembered(metadata, `in force\n${setPrefix}`, user, (scan, me) => inForceOf(scan, me, String(setPrefix)));
}

/** Every own object of the sets whose name starts with `setPrefix`, as ownInForce gives them: replaced ones too. */
export function ownObjects(metadata, user, setPrefix) {
  return remembered(metadata, `all\n${setPrefix}`, user, (scan, me) =>
    scan.marked
      .filter(
        ({ marker }) =>
          String(marker.user || "").toLowerCase() === me && String(marker.set || "").startsWith(String(setPrefix)),
      )
      .map(({ sop, series, instance, marker }) => ({
        sop,
        series,
        set: String(marker.set),
        instance,
        marker,
        records: recordsOf(instance),
      })),
  );
}

function remembered(metadata, what, user, read) {
  const me = String(user || "").toLowerCase();
  const scan = scanOf(metadata);
  const key = `${me}\n${what}`;
  if (!scan.memo.has(key)) scan.memo.set(key, read(scan, me));
  return scan.memo.get(key).slice();
}

function inForceOf(scan, me, setPrefix) {
  const out = [];
  for (const { sop, series, instance, marker } of scan.marked) {
    if (marker.empty || String(marker.user || "").toLowerCase() !== me) continue;
    const set = String(marker.set || "");
    if (!set.startsWith(setPrefix)) continue;
    if (!scan.hidden) scan.hidden = superseded(scan.metadata);
    if (!scan.hidden.has(sop)) out.push({ sop, series, set, instance, marker, records: recordsOf(instance) });
  }
  return out;
}

/** The save an object is of: objects with one of these were written together (its own when it names none). */
const saveOf = (o) => (o.records && typeof o.records.saveId === "string" && o.records.saveId ? `${o.records.saveId}\n${String((o.marker && o.marker.savedAt) || "")}` : o.sop);

function newestOf(list) {
  const best = new Map(); // set -> its newest
  const at = (o) => String(o.marker.savedAt || "");
  for (const o of list) {
    const b = best.get(o.set);
    if (!b || at(o) > at(b) || (at(o) === at(b) && instanceNumberOf(o.instance) > instanceNumberOf(b.instance))) best.set(o.set, o);
  }
  return list.filter((o) => saveOf(o) === saveOf(best.get(o.set)));
}

/**
 * What the user's own objects in the study say they replace, whether or not the study has it: Map of the replaced SOP Instance UID ->
 * [the SOP Instance UIDs of those that name it]. A tombstone is replaced only when another object names it (supersededSopUids
 * has every tombstone).
 */
export function replacedOwn(metadata, user) {
  const me = String(user || "").toLowerCase();
  const scan = scanOf(metadata);
  const key = `${me}\nreplaced by`;
  if (!scan.memo.has(key)) {
    const out = new Map();
    for (const { sop, marker } of scan.marked) {
      if (String(marker.user || "").toLowerCase() !== me || !Array.isArray(marker.supersedes)) continue;
      for (const old of marker.supersedes) if (old !== sop) out.set(old, [...(out.get(old) || []), sop]);
    }
    scan.memo.set(key, out);
  }
  return scan.memo.get(key);
}

/** The SeriesInstanceUID of an instance whose marker set is of `kind` ("gsps" is "measurements"), or null. `sopClasses`: only of one of these, where a kind has several. */
export function seriesUidFor(metadata, kind, ...sopClasses) {
  const want = kindOfSet(kind);
  const isOne = ({ SOPClassUID: of } = {}) => !sopClasses.length || sopClasses.includes(Array.isArray(of) ? of[0] : of);
  for (const { series, marker, instance } of scanOf(metadata).marked) if (kindOfSet(marker.set) === want && isOne(instance)) return series || null;
  return null;
}

/** One more than the highest InstanceNumber in the series (1 when it has none). */
export function nextInstanceNumber(metadata, seriesUid) {
  let max = 0;
  for (const series of (metadata && metadata.series) || []) {
    if (series.SeriesInstanceUID !== seriesUid) continue;
    for (const instance of series.instances || []) max = Math.max(max, instanceNumberOf(instance));
  }
  return max + 1;
}
