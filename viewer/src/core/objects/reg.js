// Spatial Registration (REG) objects: a frame pair's stored registration saved into the study. Unlike the other builders the
// dataset is made in Rust (dcmnorm's build_spatial_registration_in, through dcmnorm-wasm's writeSpatialRegistration); this
// module gives it the spec, the study facts, the UIDs and the series, and adds the user's marker.
//
//   buildRegistration({facts, metadata, record, fixedInstances, movingInstances, by, user, supersedes, now?})
//     -> {kind: "reg", dataset, sopInstanceUid, seriesInstanceUid}
//
// record           the stored registration (registration-controller.js): {fixed: {studyUid, seriesUid, forUid}, moving: {...},
//                  matrix (16 numbers, row-major, moving -> fixed), source: "manual" | "captured" | "rigid" | "auto"}
// fixedInstances,
// movingInstances  [{sopClassUid, sopInstanceUid}] the images of each side the REG references
// supersedes       SOP Instance UIDs of the user's earlier REG of this pair; only those present in the study are written
// The REG belongs to the fixed study and frame of reference (the open study). Its marker set is "reg:<moving FoR>|<fixed FoR>".
// The dates are the wasm builder's own (UTC, now); `now` is the marker's savedAt.
import { wasm } from "../import/dicom.js";
import { SERIES, EQUIPMENT_DEFAULT, el, privateMarker, lo, sh, cs, pn, pnValues, patientIdentity, isUid, randomUid, seriesUidFor, nextInstanceNumber } from "./common.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// facts.values tag -> [spec group, spec key, clip]. The patient's name and ID are not given to the Rust builder: they are
// set on its dataset afterwards, copied exactly (common.js patientIdentity), as every other object kind copies them.
const FACT_FIELDS = [
  ["00100030", "patient", "patientBirthDate", String],
  ["00100040", "patient", "patientSex", cs],
  ["00080020", "study", "studyDate", String],
  ["00080030", "study", "studyTime", String],
  ["00080050", "study", "accessionNumber", sh],
  ["00200010", "study", "studyId", sh],
  ["00081030", "study", "studyDescription", lo],
];

/** "reg:<moving FoR>|<fixed FoR>": the marker set of a frame pair's REG. */
export const regSetOf = (movingFor, fixedFor) => `reg:${movingFor}|${fixedFor}`;

function side(name, ref, instances) {
  if (!isObj(ref) || !isUid(ref.forUid)) throw new Error(`buildRegistration: the ${name} series has no frame of reference`);
  if (!isUid(ref.studyUid) || !isUid(ref.seriesUid)) throw new Error(`buildRegistration: the ${name} series is unknown`);
  return {
    frameOfReferenceUid: ref.forUid,
    studyInstanceUid: ref.studyUid,
    seriesInstanceUid: ref.seriesUid,
    instances: (Array.isArray(instances) ? instances : [])
      .filter((i) => isObj(i) && isUid(i.sopClassUid) && isUid(i.sopInstanceUid))
      .map((i) => ({ sopClassUid: i.sopClassUid, sopInstanceUid: i.sopInstanceUid })),
  };
}

const studySops = (metadata) => {
  const out = new Set();
  for (const series of (metadata && metadata.series) || []) for (const i of (series && series.instances) || []) if (i && i.SOPInstanceUID) out.add(i.SOPInstanceUID);
  return out;
};

/**
 * @param {object} args see the header
 * @returns {{kind: "reg", dataset: object, sopInstanceUid: string, seriesInstanceUid: string}}
 */
export function buildRegistration({ facts, metadata, record, fixedInstances, movingInstances, by, user, supersedes = [], now }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  if (!isObj(record) || !Array.isArray(record.matrix) || record.matrix.length !== 16) throw new Error("buildRegistration: no registration matrix");
  const fixed = side("fixed", record.fixed, fixedInstances);
  const moving = side("moving", record.moving, movingInstances);
  if (fixed.studyInstanceUid !== facts.studyUid) throw new Error("buildRegistration: the fixed series is not of this study");
  if (typeof wasm.writeSpatialRegistration !== "function") throw new Error("this dcmnorm-wasm has no writeSpatialRegistration");
  const when = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();

  const seriesInstanceUid = seriesUidFor(metadata, "reg") || randomUid();
  const sopInstanceUid = randomUid();
  const spec = {
    sopInstanceUid,
    seriesInstanceUid,
    seriesNumber: SERIES.reg.number,
    seriesDescription: SERIES.reg.description,
    instanceNumber: nextInstanceNumber(metadata, seriesInstanceUid),
    matrix: record.matrix.map(Number),
    registrationType: record.source === "rigid" || record.source === "auto" ? "auto" : "manual",
    fixed,
    moving,
    contentCreatorName: pn(by) || undefined,
    manufacturer: EQUIPMENT_DEFAULT.manufacturer,
    patient: {},
    study: {},
  };
  for (const [tag, group, key, clip] of FACT_FIELDS) {
    const v = facts.values && facts.values[tag];
    if (v) spec[group][key] = clip(v);
  }
  const written = wasm.writeSpatialRegistration(JSON.stringify(spec));
  const ds = JSON.parse(written.dataset);
  ds["00080201"] = el("SH", "+0000"); // TimezoneOffsetFromUTC: the builder's dates are UTC
  ds["00081090"] = el("LO", lo(EQUIPMENT_DEFAULT.model));
  // The patient's identity exactly as the source has it (every PN group, every value): the index files the REG under the
  // same patient as its study only then. ReferringPhysicianName keeps its component groups too.
  Object.assign(ds, patientIdentity(facts));
  for (const [tag, vr] of [["00100010", "PN"], ["00100020", "LO"]]) if (!ds[tag]) ds[tag] = { vr };
  const referring = facts.values && facts.values["00080090"];
  ds["00080090"] = referring ? { vr: "PN", Value: pnValues(referring, pn) } : { vr: "PN" };

  const inStudy = studySops(metadata);
  const replaced = (Array.isArray(supersedes) ? supersedes : []).filter((s) => typeof s === "string" && inStudy.has(s));
  privateMarker(ds, { user: String(user || by || ""), set: regSetOf(moving.frameOfReferenceUid, fixed.frameOfReferenceUid), supersedes: replaced, savedAt: when.toISOString() });
  return { kind: "reg", dataset: ds, sopInstanceUid: written.sopInstanceUid || sopInstanceUid, seriesInstanceUid: written.seriesInstanceUid || seriesInstanceUid };
}
