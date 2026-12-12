// The local viewer's index pass (docs/local-viewer.md section 2 "Index pass"): what a set of local files holds, by
// patient > study > series, with each instance's flat metadata (the rows render-server feeds buildStudyMetadata).
//
// - Candidates come from a StudyFileProvider (spec section 5.1, src/core/providers/): its list() and a WorkerReadable per
//   file. What a host opens is its own provider; a FileSystemDirectoryHandle, a File[] (paths from webkitRelativePath) or
//   one .zip / .tar / .tgz is wrapped in the built-in one (providerFor), whose archive entries are spooled IN MEMORY (no
//   OPFS, no IndexedDB: the viewer keeps no copy of study data).
// - A DICOMDIR is read first, but only as a listing: every file's own header is parsed (DICOMDIRs are often incomplete), and
//   what it lists that isn't there / what it doesn't list is only counted.
// - Non-DICOM (viewer programs, autorun, readme...) is skipped silently, counted by kind. A DICOM file that can't be read
//   (cut short, unparseable, too large to read whole) is listed in `unreadable` by path; the rest opens.
// - readFileHeader is the per-file step. It needs a synchronous random-access reader, so in the browser it runs in the
//   decode workers (src/core/decode/decode-worker.js, toSyncSource over the WorkerReadable); under Node the tests call it
//   in-process.
//
// No path or value leaves the page: this runs over local files only.

import * as D from "../import/dicom.js";
import * as S from "../import/sources.js";
import { metaTransferSyntax, normPath, MEDIA_STORAGE_DIRECTORY } from "../import/scan.js";
import { providerFor, memorySpool } from "../providers/index.js";

export { memorySpool };

export const DEFAULT_MAX_IN_MEMORY_BYTES = 1024 ** 3;
const META_PEEK_BYTES = 4096;
const PIXEL_DATA = 0x7fe00010;
const MAX_INLINE_PIXEL_DATA_CHARS = 1024;
// Pixel Data this small comes inline in readJson (bulk values up to 32 bytes are): such a file is read whole.
const SMALL_PIXEL_DATA_BYTES = 1024;
// dcmnorm's messages for a source that ends inside a value (a RandomAccessSource; a Uint8Array).
const TRUNCATED_RE = /truncated|could not read \d+ value bytes|unexpected end|end of (file|stream)/i;

const toBytes = (value) => (value instanceof Uint8Array ? value : new Uint8Array(value));

/** The patient a study belongs to: PatientID + PatientName + IssuerOfPatientID (all three, as read). */
export function patientKeyOf(facts) {
  return JSON.stringify([facts.patientId || "", facts.patientName || "", facts.issuer || ""]);
}

// Whether the encapsulated value at `offset` ends with its Sequence Delimitation Item inside the file (not cut short).
function encapsulatedComplete(source, offset) {
  const length = D.encapsulatedLength(source, offset);
  const tail = toBytes(source.read(offset + length, 8));
  return tail.length === 8 && tail[0] === 0xfe && tail[1] === 0xff && tail[2] === 0xdd && tail[3] === 0xe0 ? length : -1;
}

function dicomdirResult(base, item, source, wasm) {
  const dir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/") + 1) : "";
  try {
    return { ...base, kind: "dicomdir", listed: D.dicomdirFiles(source, wasm).map((p) => normPath(dir + p)) };
  } catch {
    // An unreadable DICOMDIR is just not used: every file is read anyway.
    return { ...base, kind: "dicomdir", listed: [] };
  }
}

/**
 * One file's header (item: {id, path, readable: WorkerReadable}): `{id, path, kind, ...}`, kind
 *   "dicom"      {size, facts, metadata}   metadata: dcmnorm's flat readJson of the file (header read only; Pixel Data as the
 *                                           BulkDataURI readJson gives it)
 *   "dicomdir"   {listed: [normalized paths]}
 *   "skipped"    {skip: kind}               not DICOM (sources.js kindOf)
 *   "unreadable" {reason}                   truncated | unparseable | too_big | missing_uids | unreadable
 * env: {wasm (loaded dcmnorm-wasm), syncSource(readable) -> {size, read(offset, length)}, readWhole(readable) -> Uint8Array}.
 */
export function readFileHeader(item, env, { maxInMemoryBytes = DEFAULT_MAX_IN_MEMORY_BYTES } = {}) {
  const { id, path, readable } = item;
  const base = { id, path };
  const unreadable = (reason) => ({ ...base, kind: "unreadable", reason });
  let source;
  let head;
  let size;
  try {
    source = env.syncSource(readable);
    size = source.size;
    head = toBytes(source.read(0, Math.min(META_PEEK_BYTES, size)));
  } catch {
    return unreadable("unreadable");
  }
  if (S.isDicomdirName(path)) return dicomdirResult(base, item, source, env.wasm);
  const sniffed = D.sniff(head);
  if (!sniffed) return { ...base, kind: "skipped", skip: S.kindOf(path) };
  // dcmnorm reads a deflated file, or one without File Meta, in full.
  const deflated = sniffed === "part10" && metaTransferSyntax(head) === D.DEFLATED;
  if ((sniffed === "raw" || deflated) && size > maxInMemoryBytes) return unreadable("too_big");
  let doc;
  try {
    doc = D.readHeader(source, env.wasm);
  } catch (error) {
    if (sniffed !== "part10") return { ...base, kind: "skipped", skip: S.kindOf(path) };
    return unreadable(TRUNCATED_RE.test(String((error && error.message) || error)) ? "truncated" : "unparseable");
  }
  const facts = D.headerFacts(doc);
  if (facts.sopClass === MEDIA_STORAGE_DIRECTORY) return dicomdirResult(base, item, source, env.wasm);
  if (!facts.study || !facts.series || !facts.sop) return unreadable("missing_uids");

  // Pixel Data cut short: the file is listed, not opened (its texture could never decode).
  const pixel = D.element(doc.dataset, PIXEL_DATA);
  let pixelRef = null;
  if (pixel && pixel.value && typeof pixel.value === "object" && Number.isFinite(pixel.value.offset)) {
    const { offset, length } = pixel.value;
    if (length >= 0) {
      if (offset + length > size) return unreadable("truncated");
      pixelRef = { offset, length };
    } else {
      const complete = encapsulatedComplete(source, offset);
      if (complete < 0) return unreadable("truncated");
      pixelRef = { offset, length: complete };
    }
  }

  let metadata;
  try {
    if (doc.pixelDataElementOffset !== null && doc.pixelDataElementOffset !== undefined && !(pixelRef && pixelRef.length <= SMALL_PIXEL_DATA_BYTES)) {
      // The header bytes alone read as the whole file does, without Pixel Data: added as readJson's own reference.
      metadata = JSON.parse(env.wasm.readJson(toBytes(source.read(0, doc.pixelDataElementOffset))));
      if (pixelRef) metadata.PixelData = { BulkDataURI: `?offset=${pixelRef.offset}&length=${pixelRef.length}` };
    } else {
      // No Pixel Data (a PDF, an SR), deflated, or no File Meta: read whole.
      if (size > maxInMemoryBytes) return unreadable("too_big");
      metadata = JSON.parse(env.wasm.readJson(toBytes(env.readWhole(readable))));
      // A deflated file's Pixel Data comes inline: not kept in the metadata (the viewer never reads it).
      const inline = metadata.PixelData && metadata.PixelData.InlineBinary;
      if (typeof inline === "string" && inline.length > MAX_INLINE_PIXEL_DATA_CHARS) delete metadata.PixelData;
    }
  } catch {
    return unreadable("unparseable");
  }
  const { study, series, sop, sopClass, modality, patientId, patientName, issuer, birthDate, studyDate, studyTime, studyDescription, frames, ts } = facts;
  return {
    ...base,
    kind: "dicom",
    size,
    facts: { study, series, sop, sopClass, modality, patientId, patientName, issuer, birthDate, studyDate, studyTime, studyDescription, frames, ts },
    metadata,
  };
}

function counter() {
  const map = new Map();
  return {
    add(key, n = 1) {
      map.set(key, (map.get(key) || 0) + n);
    },
    entries: () => Array.from(map.entries()),
    object: () => Object.fromEntries(map.entries()),
  };
}

/**
 * Indexes `input`: a StudyFileProvider, or what providerFor wraps (FileSystemDirectoryHandle | File[] | one archive File).
 * opts:
 *   readHeaders(items) -> Promise<readFileHeader results>   (the decode pool; the tests run it in-process)
 *   spool        archive entry spool for a wrapped input (default memorySpool())
 *   paths        a dropped folder's paths, parallel to a File[]
 *   signal       AbortSignal, passed to provider.list
 *   progress(event)
 * Returns {patients: [{patientKey, name, id, issuer, birthDate, studies: [studyUid]}], studies: Map(studyUid -> {studyUid,
 * patientKey, facts, modalities, instances: [{id, path, readable, size, sop, series, frames, ts, metadata}]}), files:
 * Map(id -> readable), unreadable: [{path, reason}], skipped: {byKind}, warnings: [{code, count}], dicomdir: null |
 * {listed, missing, unlisted}}.
 */
export async function indexFiles(input, opts = {}) {
  const progress = opts.progress || (() => {});
  const skipped = counter();
  const warn = counter();
  const provider = providerFor(input, { paths: opts.paths, spool: opts.spool });
  const items = [];
  let listed = 0;
  for await (const entry of provider.list(opts.signal, { progress })) {
    listed += 1;
    if (listed % 200 === 0) progress({ phase: "list", files: listed });
    try {
      const readable = await provider.readable(entry.id);
      items.push({ id: String(items.length), path: entry.path, readable });
    } catch {
      warn.add("unreadable");
    }
  }
  // What the built-in providers skipped while listing (a host's provider has no notes).
  const notes = provider.notes || {};
  for (const [kind, n] of Object.entries(notes.skipped || {})) skipped.add(kind, n);
  for (const [code, n] of Object.entries(notes.warnings || {})) warn.add(code, n);

  // DICOMDIR first: its listing orders the rest (listed files first), nothing more.
  const isDir = (item) => S.isDicomdirName(item.path);
  const dirResults = await opts.readHeaders(items.filter(isDir));
  const inDicomdir = new Set(dirResults.flatMap((r) => r.listed || []));
  const rest = items.filter((item) => !isDir(item));
  rest.sort((a, b) => Number(!inDicomdir.has(normPath(a.path))) - Number(!inDicomdir.has(normPath(b.path))));
  progress({ phase: "index", done: 0, total: rest.length });
  const results = [...dirResults, ...(await opts.readHeaders(rest))];

  const files = new Map(items.map((item) => [item.id, item.readable]));
  const studies = new Map();
  const patients = new Map();
  const sops = new Set();
  const unreadable = [];
  const seenPaths = [];
  let dicomdirs = 0;
  for (const r of results) {
    if (r.kind === "dicomdir") {
      dicomdirs += 1;
      skipped.add("dicomdir");
      continue;
    }
    if (r.kind === "skipped") {
      skipped.add(r.skip);
      continue;
    }
    if (r.kind === "unreadable") {
      unreadable.push({ path: r.path, reason: r.reason });
      continue;
    }
    const f = r.facts;
    seenPaths.push(normPath(r.path));
    if (sops.has(f.sop)) {
      warn.add("duplicate_sop");
      continue;
    }
    let study = studies.get(f.study);
    if (study && study.patientKey !== patientKeyOf(f)) {
      // A study UID seen under two patients (bad data, e.g. an export that reuses UIDs) stays with the first: the other
      // patient's files are left out and counted, never shown under the first patient's name.
      warn.add("study_patient_conflict");
      continue;
    }
    sops.add(f.sop);
    if (!study) {
      study = { studyUid: f.study, patientKey: patientKeyOf(f), facts: f, modalities: new Set(), instances: [] };
      studies.set(f.study, study);
      let patient = patients.get(study.patientKey);
      if (!patient) {
        patient = { patientKey: study.patientKey, name: f.patientName, id: f.patientId, issuer: f.issuer, birthDate: f.birthDate, studies: [] };
        patients.set(study.patientKey, patient);
      }
      patient.studies.push(f.study);
    }
    if (f.modality && !study.modalities.has(f.modality)) study.modalities.add(f.modality);
    study.instances.push({ id: r.id, path: r.path, readable: files.get(r.id), size: r.size, sop: f.sop, series: f.series, frames: f.frames, ts: f.ts, metadata: r.metadata });
  }

  const byDate = (a, b) => (studies.get(b).facts.studyDate || "").localeCompare(studies.get(a).facts.studyDate || "") || (a < b ? -1 : 1);
  const patientList = Array.from(patients.values());
  patientList.forEach((p) => p.studies.sort(byDate));
  patientList.sort((a, b) => (a.name || "").localeCompare(b.name || "") || (a.patientKey < b.patientKey ? -1 : 1));

  let dicomdir = null;
  if (dicomdirs) {
    const present = new Set(seenPaths);
    dicomdir = {
      listed: inDicomdir.size,
      missing: [...inDicomdir].filter((p) => !present.has(p)).length,
      unlisted: seenPaths.filter((p) => !inDicomdir.has(p)).length,
    };
  }
  progress({ phase: "index", done: rest.length, total: rest.length });
  return {
    patients: patientList,
    studies,
    files,
    unreadable,
    skipped: { byKind: skipped.object() },
    warnings: warn.entries().map(([code, count]) => ({ code, count })),
    dicomdir,
  };
}

/** One study as the chooser and the priors list show it. */
export function studySummary(study) {
  return {
    studyUid: study.studyUid,
    description: study.facts.studyDescription || "",
    date: study.facts.studyDate || "",
    modalities: Array.from(study.modalities),
    instanceCount: study.instances.length,
  };
}

/** WasmSource's `ready` value: {patients: [{patientKey, name, id, studies: [studySummary]}], unreadable, skipped, warnings, dicomdir}. */
export function summarize(index) {
  return {
    patients: index.patients.map((p) => ({ patientKey: p.patientKey, name: p.name, id: p.id, studies: p.studies.map((uid) => studySummary(index.studies.get(uid))) })),
    unreadable: index.unreadable,
    skipped: index.skipped,
    warnings: index.warnings,
    dicomdir: index.dicomdir,
  };
}
