// Key Object Selection documents: the viewer's key images saved as a KOS (TID 2010) any viewer shows, with the user's marker so
// this viewer restores them as the user's own key images (src/viewer/key-images.js fromMetadata).
//
//   buildKos({facts, metadata, title, references, extraSeries?, by, user, supersedes, now?})
//     -> {kind: "kos", dataset, sopInstanceUid, seriesInstanceUid}
//   resolveKosReferences(metadata, references, {studyUid, anyClass?}) -> {groups, skipped: [{id, reason}]}
//
// title        {value, scheme = "DCM", meaning} from CID 7010 (default 113000 Of Interest); clipped to the VR lengths
// references   [{sop, frame?, sopClass?, study?, id?}] key images: resolved against `metadata`, which is the authority for the
//              series and the SOP class; frames of one instance become one IMAGE item (a whole-instance reference wins over
//              frames of it). A reference that is not in the study, of another study, not an image, or of a frame the image
//              does not have is left out (`skipped`).
// extraSeries  more instances of the study to point at: [{sop, sopClass?}]; the tombstone's replaced KOS
// tombstone     no key image is left (`references` resolve to nothing) and `extraSeries` names the KOS it replaces: a
//              COMPOSITE item points at it, no IMAGE item claims an image is key, the marker says `empty: true`
// supersedes   SOP Instance UIDs of the user's earlier KOS (valid UIDs only; the study's metadata need not list them: this
//              session's last KOS, under a host source without addObjects)
// extraSeries  [{sop, sopClass, series?}] non-image references (a tombstone's KOS); `series` places one the metadata doesn't list
// A frame of an image with one frame is a reference to the whole image (no ReferencedFrameNumber).
// The series is the study's existing key image series, else a new one; the instance number goes on from it.
import {
  SOP_CLASS, SERIES, el, seq, code, codeSeq, baseDataset, privateMarker, sopRefItem, evidenceSequence, daOf, tmOf, lo, sh, pn,
  isUid, isImageClass, randomUid, seriesUidFor, nextInstanceNumber,
} from "./common.js";

export const KOS_DEFAULT_TITLE = Object.freeze({ value: "113000", scheme: "DCM", meaning: "Of Interest" });

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const first = (v) => (Array.isArray(v) ? v[0] : v);
const numberOf = (v) => {
  const n = Number(first(v));
  return Number.isFinite(n) ? n : 0;
};

const item = (rel, type, conceptCode, rest = {}) => ({
  "0040A010": el("CS", rel),
  "0040A040": el("CS", type),
  ...(conceptCode ? { "0040A043": codeSeq(...conceptCode) } : {}),
  ...rest,
});

// Person observer context (TID 1002 -> TID 1003): Observer Type = Person, Person Observer Name.
function observerContext(name) {
  return [
    item("HAS OBS CONTEXT", "CODE", ["121005", "DCM", "Observer Type"], { "0040A168": seq(code("121006", "DCM", "Person")) }),
    item("HAS OBS CONTEXT", "PNAME", ["121008", "DCM", "Person Observer Name"], { "0040A123": el("PN", pn(name)) }),
  ];
}

// The Referenced Request (the order the document belongs to; the report SR uses it too): only the accession number is known here.
export function referencedRequest(facts) {
  const accession = sh(facts.values["00080050"]);
  if (!accession) return null;
  return {
    "0020000D": el("UI", facts.studyUid),
    "00081110": seq(), // ReferencedStudySequence (2)
    "00080050": el("SH", accession),
    "00080051": seq(), // IssuerOfAccessionNumberSequence (2)
    "00402016": { vr: "LO" }, // PlacerOrderNumberImagingServiceRequest (2)
    "00402017": { vr: "LO" }, // FillerOrderNumberImagingServiceRequest (2)
    "00401001": { vr: "SH" }, // RequestedProcedureID (2)
    "00321060": { vr: "LO" }, // RequestedProcedureDescription (2)
    "00321064": seq(), // RequestedProcedureCodeSequence (2)
  };
}

// sop -> {series, seriesObj, instance, sopClass, frames} of the study's instances.
function indexStudy(metadata) {
  const out = new Map();
  for (const series of (metadata && metadata.series) || []) {
    for (const instance of (series && series.instances) || []) {
      const sop = instance && instance.SOPInstanceUID;
      if (!sop || out.has(sop)) continue;
      const sopClass = first(instance.SOPClassUID) || first(series.SOPClassUID) || first(metadata.SOPClassUID) || "";
      out.set(sop, { series: series.SeriesInstanceUID, sopClass, frames: Math.max(1, Math.floor(numberOf(instance.NumberOfFrames)) || 1) });
    }
  }
  return out;
}

/**
 * Resolves references against the study: one group per instance, first-seen order, frames sorted.
 * @returns {{groups: Array<{study, series, sop, sopClass, frames: number[]}>, skipped: Array<{id: string, reason: string}>}}
 */
export function resolveKosReferences(metadata, references, { studyUid, anyClass = false } = {}) {
  const index = indexStudy(metadata);
  const skipped = [];
  const out = new Map();
  for (const r of Array.isArray(references) ? references : []) {
    const id = isObj(r) && typeof r.id === "string" ? r.id : String((r && r.sop) || "");
    if (!isObj(r) || !isUid(r.sop)) {
      skipped.push({ id, reason: "not_drawable" });
      continue;
    }
    if (r.study && studyUid && r.study !== studyUid) {
      skipped.push({ id, reason: "other_study" });
      continue;
    }
    const known = index.get(r.sop);
    if (!known || !isUid(known.series)) {
      skipped.push({ id, reason: "not_in_study" });
      continue;
    }
    const sopClass = isUid(known.sopClass) ? known.sopClass : isUid(r.sopClass) ? r.sopClass : "";
    if (!sopClass || (!anyClass && !isImageClass(sopClass))) {
      skipped.push({ id, reason: sopClass ? "not_image" : "sop_class_unknown" });
      continue;
    }
    let wantsFrame = r.frame !== undefined && r.frame !== null;
    if (wantsFrame && !(Number.isInteger(r.frame) && r.frame >= 1 && r.frame <= known.frames)) {
      skipped.push({ id, reason: "bad_frame" });
      continue;
    }
    // A single-frame image is referenced whole: no ReferencedFrameNumber.
    if (wantsFrame && known.frames <= 1) wantsFrame = false;
    if (!out.has(r.sop)) out.set(r.sop, { study: studyUid, series: known.series, sop: r.sop, sopClass, frames: [], whole: false });
    const g = out.get(r.sop);
    if (wantsFrame) g.frames.push(r.frame);
    else g.whole = true;
  }
  // A whole-instance reference wins over frame references of the same instance.
  const groups = [...out.values()].map(({ whole, ...g }) => ({ ...g, frames: whole ? [] : [...new Set(g.frames)].sort((a, b) => a - b) }));
  return { groups, skipped };
}

// The one owner string of a save: the user key, else the display name (as gsps.js).
const ownerOf = (user, by) => String(user || by || "");

/**
 * @param {object} args see the header
 * @returns {{kind: "kos", dataset: object, sopInstanceUid: string, seriesInstanceUid: string}}
 */
export function buildKos({ facts, metadata, title, references, extraSeries = [], by, user, supersedes = [], now }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const wanted = isObj(title) && sh(title.value) ? title : KOS_DEFAULT_TITLE;
  const t = { value: sh(wanted.value), scheme: sh(wanted.scheme) || "DCM", meaning: lo(wanted.meaning) || sh(wanted.value) };
  const images = resolveKosReferences(metadata, references, { studyUid: facts.studyUid }).groups;
  const extras = resolveKosReferences(metadata, extraSeries, { studyUid: facts.studyUid, anyClass: true }).groups.filter((g) => !images.some((i) => i.sop === g.sop));
  const inStudy = indexStudy(metadata);
  // An own KOS this session stored that the metadata doesn't list (a host source without addObjects): referenced by the
  // series it was stored in.
  for (const e of Array.isArray(extraSeries) ? extraSeries : []) {
    if (!isObj(e) || !isUid(e.sop) || !isUid(e.series) || !isUid(e.sopClass) || extras.some((g) => g.sop === e.sop) || images.some((g) => g.sop === e.sop)) continue;
    if (inStudy.has(e.sop)) continue;
    extras.push({ study: facts.studyUid, series: e.series, sop: e.sop, sopClass: e.sopClass, frames: [] });
  }
  if (!images.length && !extras.length) throw new Error("buildKos: no resolvable image references");
  const tombstone = !images.length;
  const groups = [...images, ...extras];

  const replaced = [...new Set((Array.isArray(supersedes) ? supersedes : []).filter(isUid))];
  const seriesInstanceUid = seriesUidFor(metadata, "kos") || randomUid();
  const sopInstanceUid = randomUid();
  const ds = baseDataset({
    facts, sopClass: SOP_CLASS.KOS, sopInstanceUid, seriesInstanceUid, series: SERIES.kos,
    instanceNumber: nextInstanceNumber(metadata, seriesInstanceUid), now: when,
  });
  // Key Object Document
  ds["00080023"] = el("DA", daOf(when, facts)); // ContentDate
  ds["00080033"] = el("TM", tmOf(when, facts));
  const request = referencedRequest(facts);
  if (request) ds["0040A370"] = seq(request);
  ds["0040A375"] = seq(...evidenceSequence(groups)); // CurrentRequestedProcedureEvidenceSequence
  // SR Document Content (root)
  ds["0040A040"] = el("CS", "CONTAINER");
  ds["0040A043"] = codeSeq(t.value, t.scheme, t.meaning);
  ds["0040A050"] = el("CS", "SEPARATE");
  ds["0040A504"] = seq({ "00080105": el("CS", "DCMR"), "0040DB00": el("CS", "2010") }); // ContentTemplateSequence

  const content = [];
  const name = String(by || "").trim();
  if (name) content.push(...observerContext(name));
  for (const g of groups) {
    content.push(item("CONTAINS", g.sopClass === SOP_CLASS.KOS ? "COMPOSITE" : "IMAGE", null, { "00081199": seq(sopRefItem({ sopClass: g.sopClass, sop: g.sop, frames: g.frames })) }));
  }
  ds["0040A730"] = seq(...content);

  privateMarker(ds, { user: ownerOf(user, by), set: "kos", supersedes: replaced, savedAt: when.toISOString(), empty: tombstone });
  return { kind: "kos", dataset: ds, sopInstanceUid, seriesInstanceUid };
}
