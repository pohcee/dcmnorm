// What a storage hands out, read in the page as the viewer's workers read it: the bytes behind a WorkerReadable, and whether
// they are an object's. Each *Fault answers null, or [what is wrong, the rule it breaks (rules.js)].

import { RULES } from "./rules.js";

/** The object in words: which image of which series, and its UID. */
export const nameOf = ({ sop, header }) => {
  const text = (tag) => (header && header[tag] && header[tag].Value ? header[tag].Value[0] : "?");
  return `image ${text("00200013")} of series ${text("00200011")} (${sop})`;
};

async function blobBytes(blob, from, length) {
  return new Uint8Array(await blob.slice(from, from + length).arrayBuffer());
}

/** The OPFS files that a WorkerReadable reads from. */
export function filesOf(readable) {
  if (readable.kind === "parts") return readable.parts.map((p) => p.handle);
  return readable.kind === "opfs" ? [readable.handle] : [];
}

// Where the parts stop following each other, or are not what the types say.
function partsFault({ size, parts }, name) {
  if (!Array.isArray(parts) || !parts.length) return [`readable() of ${name} gives no parts`, RULES.holes];
  if (!Number.isInteger(size)) return [`readable() of ${name} doesn't say the size of the file`, RULES.size];
  let end = 0;
  for (const { at, handle, offset, length } of parts) {
    if (!handle || typeof handle.getFile !== "function") return [`a part of ${name} has no FileSystemFileHandle`, RULES.part];
    if (![at, offset, length].every(Number.isInteger)) return [`a part of ${name} lacks at, offset or length`, RULES.part];
    if (at !== end) return [`the parts of ${name} ${at > end ? "leave a hole" : "overlap"}: one ends at byte ${end}, the next starts at ${at}`, RULES.holes];
    end = at + length;
  }
  return null;
}

/**
 * Reads all that `readable` gives -> {fault} or {size, bytes, whole}. `whole`: its kind says that it is the whole file.
 */
export async function readAll(readable, name) {
  if (!readable || typeof readable !== "object") return { fault: [`readable() of ${name} gives ${readable === null ? "null" : typeof readable}`, RULES.part] };
  const { kind } = readable;
  try {
    if (kind === "bytes") return { size: readable.bytes.length, bytes: readable.bytes, whole: true };
    if (kind === "file" || kind === "opfs") {
      const file = kind === "file" ? readable.file : await readable.handle.getFile();
      return { size: file.size, bytes: await blobBytes(file, 0, file.size), whole: true };
    }
    if (kind !== "parts") return { fault: [`readable() of ${name} is of the kind "${kind}", which the viewer doesn't know`, RULES.part] };
    const fault = partsFault(readable, name);
    if (fault) return { fault };
    const read = await Promise.all(readable.parts.map(async ({ handle, offset, length }) => blobBytes(await handle.getFile(), offset, length)));
    const short = read.findIndex((bytes, i) => bytes.length !== readable.parts[i].length);
    if (short >= 0) return { fault: [`the part of ${name} at byte ${readable.parts[short].at} says ${readable.parts[short].length} bytes, its file has ${read[short].length} there`, RULES.part] };
    const bytes = new Uint8Array(read.reduce((n, b) => n + b.length, 0));
    read.forEach((b, i) => bytes.set(b, readable.parts[i].at));
    return { size: readable.size, bytes, whole: false };
  } catch (error) {
    return { fault: [`a file of ${name} can't be read: ${error && error.message ? error.message : error}`, RULES.part] };
  }
}

/** The first byte in which the two differ, or -1; only as far as both go. */
export function differsAt(a, b) {
  const most = Math.min(a.length, b.length);
  for (let i = 0; i < most; i += 1) if (a[i] !== b[i]) return i;
  return -1;
}

/** Whether `readable` gives the bytes [0, available) of `object`, and nothing that is wrong. */
export async function readableFault(object, readable, available = object.bytes.length) {
  const name = nameOf(object);
  const { fault, size, bytes, whole } = await readAll(readable, name);
  if (fault) return fault;
  if (whole && bytes.length !== object.bytes.length) return [`readable() of ${name} gives ${bytes.length} bytes as the kind "${readable.kind}", the file has ${object.bytes.length}`, RULES.whole];
  if (size !== object.bytes.length) return [`readable() of ${name} says a size of ${size}, the file has ${object.bytes.length} bytes`, RULES.size];
  const at = differsAt(bytes, object.bytes);
  if (at >= 0) return [`the bytes of ${name} are not those of its file, from byte ${at} on`, RULES.part10];
  if (bytes.length < available) return [`the parts of ${name} end at byte ${bytes.length}, and ${available} are said to be there`, RULES.holes];
  return null;
}

// ---- headers ------------------------------------------------------------------------------------------------------------

const text = (value) => String(value && typeof value === "object" ? value.Alphabetic || "" : value).replace(/[\s^]+$/, "");
const sameValue = (a, b, vr) => (vr === "DS" || vr === "IS" ? Number(a) === Number(b) : text(a) === text(b));
const PIXELS = "7FE00010";
const CHARSET = "00080005"; // the host's JSON is UTF-8, whatever the file's was

/** Whether `dicom` is the header of `object`, as the host was given it. */
export function headerFault(object, dicom) {
  const name = nameOf(object);
  if (!dicom || typeof dicom !== "object") return [`headers() gives no header for ${name}`, RULES.header];
  const of = (tag) => dicom[tag] && dicom[tag].Value && text(dicom[tag].Value[0]);
  if (of("00080018") !== object.sop) return [`headers() gives for ${name} the header of another object (${of("00080018")})`, RULES.header];
  if (dicom[PIXELS]) return [`the header of ${name} has Pixel Data`, RULES.header];
  for (const [tag, { vr, Value }] of Object.entries(object.header)) {
    if (tag === CHARSET) continue;
    const given = dicom[tag];
    if (!given) return [`the header of ${name} lacks (${tag.slice(0, 4)},${tag.slice(4)}) and doesn't mark it as left out: for the viewer it was removed`, RULES.headerComplete];
    if (!Value) continue; // a large binary one: left out with a mark, or given as it is
    if (!Array.isArray(given.Value)) return [`the header of ${name} marks (${tag.slice(0, 4)},${tag.slice(4)}), a short text or number, as left out`, RULES.leftOut];
    if (given.Value.length !== Value.length || !Value.every((v, i) => sameValue(v, given.Value[i], vr))) {
      const say = (values) => values.map(text).join("\\");
      return [`the header of ${name} has "${say(given.Value)}" as (${tag.slice(0, 4)},${tag.slice(4)}), the object "${say(Value)}"`, tag.startsWith("0028") ? RULES.headerPixels : RULES.header];
    }
  }
  return null;
}

// ---- the state ------------------------------------------------------------------------------------------------------------

/** JSON that is the same for the same content, whatever the order of the names. */
export const canonical = (value) =>
  JSON.stringify(value, (key, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

const SUMMARY = { studyDate: "StudyDate", studyTime: "StudyTime", studyDescription: "StudyDescription", accessionNumber: "AccessionNumber", patientName: "PatientName", patientId: "PatientID", patientBirthDate: "PatientBirthDate", patientSex: "PatientSex" };
const plain = (value) => text(value).replace(/\.0+$/, "");

/** Whether `summary` says the same as `want`, which was made from the objects' headers; only what it says at all. */
export function summaryFault(summary, want, where) {
  if (!summary || typeof summary !== "object") return [`${where} has no summary`, RULES.summary];
  if (summary.studyInstanceUID !== want.studyInstanceUID) return [`the summary of ${where} is of the study "${summary.studyInstanceUID}", not of ${want.studyInstanceUID}`, RULES.summary];
  for (const [field, attribute] of Object.entries(SUMMARY)) {
    if (summary[field] === undefined || summary[field] === null) continue;
    if (plain(summary[field]) !== plain(want[field] ?? "")) return [`the summary of ${where} says ${field} "${summary[field]}", the headers say ${attribute} "${want[field] ?? ""}"`, RULES.summary];
  }
  if (!Array.isArray(summary.modalities) || want.modalities.some((m) => !summary.modalities.includes(m))) return [`the summary of ${where} has the modalities ${JSON.stringify(summary.modalities)}, the headers ${JSON.stringify(want.modalities)}`, RULES.summary];
  return null;
}

/**
 * Whether `changes`, applied to the snapshot `old`, gives the snapshot `now`. `asked`: the call, in words.
 */
export function changesFault(old, changes, now, asked) {
  if (!changes || typeof changes !== "object") return [`${asked} gives ${changes === null ? "null" : typeof changes}`, RULES.changed];
  if (changes.revision !== now.revision) return [`${asked} is of revision ${changes.revision}, the snapshot of ${now.revision}`, RULES.revision];
  const from = changes.full || old;
  const states = new Map(from.instances.map((i) => [i.sop, i]));
  if (!changes.full) for (const state of changes.instances || []) states.set(state.sop, state);
  for (const state of now.instances) {
    const got = states.get(state.sop);
    if (!got) return [`${asked} leaves out the instance ${state.sop}, which was added since`, RULES.changed];
    if (canonical(got) !== canonical(state)) return [`${asked} leaves out that the instance ${state.sop} changed: by it bytes are "${got.bytes}", in the snapshot "${state.bytes}"`, RULES.changed];
  }
  if (states.size > now.instances.length) return [`${asked} has ${states.size} instances, the snapshot ${now.instances.length}`, RULES.removed];
  const listing = (!changes.full && changes.listing) || from.listing;
  if (listing !== now.listing) return [`${asked} doesn't say that the listing is "${now.listing}" now`, RULES.changed];
  const summary = (!changes.full && changes.summary) || from.summary;
  if (canonical(summary) !== canonical(now.summary)) return [`${asked} doesn't give the summary, which changed since`, RULES.changed];
  return null;
}
