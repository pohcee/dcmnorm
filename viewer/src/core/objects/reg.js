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
// supersedes       SOP Instance UIDs of the user's earlier REG of this pair (valid UIDs only; the study's metadata need not
//                  list them: this session's last REG, under a host source without addObjects)
// The REG belongs to the fixed study and frame of reference (the open study). Its marker set is "reg:<moving FoR>|<fixed FoR>".
// Its dates and times are `now` (the marker's savedAt, the same instant) in the study's convention (common.js daOf): the
// source's TimezoneOffsetFromUTC, copied, when it has one, else local time and no offset.
import { wasm } from "../import/dicom.js";
import { SERIES, EQUIPMENT_DEFAULT, el, privateMarker, lo, sh, cs, pn, pnValues, patientIdentity, isUid, randomUid, seriesUidFor, nextInstanceNumber, daOf, tmOf, studyTzOf } from "./common.js";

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

/**
 * @param {object} args see the header
 * @returns {{kind: "reg", dataset: object, sopInstanceUid: string, seriesInstanceUid: string}}
 */
// wasmModule (tests): another dcmnorm-wasm (an older one, that ignores the date and time arguments).
export function buildRegistration({ facts, metadata, record, fixedInstances, movingInstances, by, user, supersedes = [], now, wasmModule = wasm }) {
  if (!facts || !facts.studyUid) throw new Error("source has no StudyInstanceUID");
  if (!isObj(record) || !Array.isArray(record.matrix) || record.matrix.length !== 16) throw new Error("buildRegistration: no registration matrix");
  const fixed = side("fixed", record.fixed, fixedInstances);
  const moving = side("moving", record.moving, movingInstances);
  if (fixed.studyInstanceUid !== facts.studyUid) throw new Error("buildRegistration: the fixed series is not of this study");
  if (typeof wasmModule.writeSpatialRegistration !== "function") throw new Error("this dcmnorm-wasm has no writeSpatialRegistration");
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
  const written = wasmModule.writeSpatialRegistration(JSON.stringify(spec), undefined, daOf(when, facts), tmOf(when, facts));
  const ds = JSON.parse(written.dataset);
  // The dates and times in the study's convention, whatever the wasm wrote: an older dcmnorm-wasm ignores the date and
  // time arguments and writes its own UTC clock, which the offset below would then mislabel.
  const da = daOf(when, facts);
  const tm = tmOf(when, facts);
  for (const [daTag, tmTag] of [["00080012", "00080013"], ["00080021", "00080031"], ["00080023", "00080033"]]) {
    if (ds[daTag]) ds[daTag] = el("DA", da);
    if (ds[tmTag]) ds[tmTag] = el("TM", tm);
  }
  const tz = studyTzOf(facts);
  if (tz) ds["00080201"] = el("SH", tz); // TimezoneOffsetFromUTC: the source's, copied
  else delete ds["00080201"];
  ds["00081090"] = el("LO", lo(EQUIPMENT_DEFAULT.model));
  // The patient's identity exactly as the source has it (every PN group, every value): the index files the REG under the
  // same patient as its study only then. ReferringPhysicianName keeps its component groups too.
  Object.assign(ds, patientIdentity(facts));
  for (const [tag, vr] of [["00100010", "PN"], ["00100020", "LO"]]) if (!ds[tag]) ds[tag] = { vr };
  const referring = facts.values && facts.values["00080090"];
  ds["00080090"] = referring ? { vr: "PN", Value: pnValues(referring, pn) } : { vr: "PN" };

  const replaced = [...new Set((Array.isArray(supersedes) ? supersedes : []).filter(isUid))];
  privateMarker(ds, { user: String(user || by || ""), set: regSetOf(moving.frameOfReferenceUid, fixed.frameOfReferenceUid), supersedes: replaced, savedAt: when.toISOString() });
  return { kind: "reg", dataset: ds, sopInstanceUid: written.sopInstanceUid || sopInstanceUid, seriesInstanceUid: written.seriesInstanceUid || seriesInstanceUid };
}
