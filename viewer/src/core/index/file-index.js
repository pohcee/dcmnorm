// The local viewer's index pass (docs/viewer.md; spec section 4): what a set of local files holds, by
// patient > study > series, with each instance's flat metadata (the rows of viewer-core's buildStudyMetadata).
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
import { readFailure } from "../providers/worker-readable.js";
import { toCachedFrameIndex } from "./frame-index-cache.js";
import { entryFacts, headerResult, withHostHeader } from "./header-result.js";
import { VIDEO_TRANSFER_SYNTAXES } from "../decode/video-ops.js";
import { readSlideHeader } from "./slide-file.js";

export { memorySpool, headerResult, withHostHeader };

// The bound on a whole-file read: what is still read whole (no File Meta, deflated, no Pixel Data) and is larger is
// listed unreadable ("too_big"). A Part 10 file with Pixel Data is never read whole here, whatever its size: its header
// and frame index come from indexFrames (bounded reads).
export const WHOLE_READ_MAX_BYTES = 1024 ** 3;
const META_PEEK_BYTES = 4096;
const PIXEL_DATA = 0x7fe00010;
const MAX_INLINE_PIXEL_DATA_CHARS = 1024;
// Pixel Data this small comes inline in readJson (bulk values up to 32 bytes are): such a file is read whole.
const SMALL_PIXEL_DATA_BYTES = 1024;
// dcmnorm's messages for a source that ends inside a value (a RandomAccessSource; a Uint8Array).
const TRUNCATED_RE = /truncated|could not read \d+ value bytes|unexpected end|end of (file|stream)/i;
const BIG_ENDIAN_TS = "1.2.840.10008.1.2.2";

// Bytes that are still arriving, or that the storage fails to give, are no fault of the file: such an error is thrown on, as
// DV_DATA_PENDING or DV_STORAGE_FAILED.
function throwReadFailure(error) {
  const failure = readFailure(error);
  if (failure) throw failure;
}

const toBytes = (value) => (value instanceof Uint8Array ? value : new Uint8Array(value));

/** The patient a study belongs to: PatientID + PatientName + IssuerOfPatientID (all three, as read). */
export function patientKeyOf(facts) {
  return JSON.stringify([facts.patientId || "", facts.patientName || "", facts.issuer || ""]);
}

function dicomdirResult(base, item, source, wasm) {
  const dir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/") + 1) : "";
  try {
    return { ...base, kind: "dicomdir", listed: D.dicomdirFiles(source, wasm).map((p) => normPath(dir + p)) };
  } catch (error) {
    throwReadFailure(error);
    // An unreadable DICOMDIR is just not used: every file is read anyway.
    return { ...base, kind: "dicomdir", listed: [] };
  }
}

// Whether the encapsulated value at `offset` ends with its Sequence Delimitation Item inside the file (not cut short): its
// length without the delimiter, or -1. Only the header path for files indexFrames refused uses it.
function encapsulatedComplete(source, offset) {
  const length = D.encapsulatedLength(source, offset);
  const tail = toBytes(source.read(offset + length, 8));
  return tail.length === 8 && tail[0] === 0xfe && tail[1] === 0xff && tail[2] === 0xdd && tail[3] === 0xe0 ? length : -1;
}

const UNDEFINED_LENGTH = 0xffffffff;
const near = (a, b) => a === b || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

// A cached index still describes the file when, at what it names, the file holds what it says (size and mtime are in the
// cache key; these catch a header rewritten in place with both kept):
// - the Pixel Data element at pixelDataOffset, its declared length valueLength (native) or undefined (encapsulated);
// - for an encapsulated file, an item tag at the first span.
function cachedStructureHolds(cached, source) {
  if (!cached || cached.version !== 1 || !cached.complete || !cached.spans || !cached.spans.length || !cached.pixel) return false;
  const at = cached.pixelDataOffset;
  const headerLength = cached.valueOffset - at;
  if (!Number.isSafeInteger(at) || at < 0 || (headerLength !== 8 && headerLength !== 12)) return false;
  try {
    const element = toBytes(source.read(at, headerLength));
    if (element.length !== headerLength) return false;
    const view = new DataView(element.buffer, element.byteOffset, element.byteLength);
    const little = cached.pixel.transferSyntaxUid !== BIG_ENDIAN_TS;
    if (view.getUint16(0, little) !== 0x7fe0 || view.getUint16(2, little) !== 0x0010) return false;
    const declared = view.getUint32(headerLength - 4, little);
    if (declared !== (cached.pixel.encapsulated ? UNDEFINED_LENGTH : cached.valueLength)) return false;
    if (cached.pixel.encapsulated) {
      const item = toBytes(source.read(cached.spans[0], 4));
      if (!(item.length === 4 && item[0] === 0xfe && item[1] === 0xff && item[2] === 0x00 && item[3] === 0xe0)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ...and the file's header (read anyway, for the metadata) still gives the cached pixel layout, and, for an object
// without functional groups or a Modality LUT, the cached frame-0 rescale. An attribute the header lacks is not compared.
function cachedMatchesHeader(cached, metadata) {
  const pixel = cached.pixel;
  const num = (value) => (value === undefined || value === null || value === "" ? undefined : Number(String(value).split("\\")[0]));
  const text = (value) => (value === undefined || value === null ? undefined : String(value).split("\\")[0].replace(/\0+$/, "").trim());
  const checks = [
    [num(metadata.Rows), pixel.rows],
    [num(metadata.Columns), pixel.columns],
    [num(metadata.BitsAllocated), pixel.bitsAllocated],
    [num(metadata.BitsStored), pixel.bitsStored],
    [num(metadata.PixelRepresentation), pixel.pixelRepresentation],
    [num(metadata.SamplesPerPixel), pixel.samplesPerPixel],
    [text(metadata.PhotometricInterpretation), pixel.photometricInterpretation],
    [text(metadata.TransferSyntaxUID), pixel.transferSyntaxUid],
  ];
  for (const [fresh, kept] of checks) if (fresh !== undefined && fresh !== kept) return false;
  const frames = num(metadata.NumberOfFrames);
  if (Math.max(1, Number.isSafeInteger(frames) ? frames : 1) !== Math.max(1, pixel.numberOfFrames || 1)) return false;
  const values = cached.values;
  const enhanced = metadata.PerFrameFunctionalGroupsSequence !== undefined || metadata.SharedFunctionalGroupsSequence !== undefined;
  if (values && values.slope && values.slope.length && !enhanced && !pixel.hasModalityLutSequence && metadata.ModalityLUTSequence === undefined) {
    const slope = num(metadata.RescaleSlope) ?? num(metadata.DoseGridScaling); // render.rs resolve_rescale
    const intercept = num(metadata.RescaleIntercept);
    if (!near(Number.isFinite(slope) ? slope : 1, values.slope[0]) || !near(Number.isFinite(intercept) ? intercept : 0, values.intercept[0])) return false;
  }
  return true;
}

// A Part 10, non-deflated file: a cached index that still holds, or indexFrames; then readJson of the header bytes only.
// null: indexFrames found no Pixel Data, or refused the file (an impossible NumberOfFrames, a transfer syntax it doesn't
// know, ...): the caller's header path reads it as before.
function indexedHeader(item, env, source, size, base, opts) {
  const unreadable = (reason) => ({ ...base, kind: "unreadable", reason });
  let index = null;
  let from = null;
  let headerMetadata = null;
  const partial = source.available !== undefined && source.available < size;
  if (item.cachedIndex && cachedStructureHolds(item.cachedIndex, source)) {
    try {
      const metadata = JSON.parse(env.wasm.readJson(toBytes(source.read(0, item.cachedIndex.pixelDataOffset))));
      if (cachedMatchesHeader(item.cachedIndex, metadata)) {
        index = item.cachedIndex;
        from = "cache";
        headerMetadata = metadata;
      }
    } catch {
      // Scanned below.
    }
  }
  if (!index) {
    try {
      const options = { useOffsetTables: opts.useOffsetTables !== false };
      if (opts.window != null) options.window = opts.window;
      // Over an object that is still arriving: the frames that are whole in what is here.
      if (partial) options.availableBytes = source.available;
      if (partial && item.resume) options.resume = item.resume;
      index = env.wasm.indexFrames(source, options);
    } catch (error) {
      throwReadFailure(error);
      if (error && error.code === "DV_FRAME_ARGUMENT") throw error;
      if (error && error.code === "DV_FRAMES_IO") return unreadable("unreadable");
      return null;
    }
    from = "scan";
  }
  const arriving = partial && !index.complete;
  const more = arriving ? { needBytes: index.needBytes || size, ...(index.resume ? { resume: index.resume } : {}) } : {};
  // The header isn't all here, or its frames can't be told before the object is whole.
  if (arriving && (index.unsupported || !index.pixel || !(index.pixelDataOffset >= 0))) return { ...base, kind: "pending", ...more, ...(index.unsupported ? { needBytes: size } : {}) };
  if (!(index.pixelDataOffset >= 0)) return null;
  const encapsulated = index.pixel ? index.pixel.encapsulated : index.method !== "native";
  // A video cut short still plays up to there (and the pane says so); an image cut short could never decode.
  const cutVideo = !index.complete && index.fragments > 0 && !!index.pixel && VIDEO_TRANSFER_SYNTAXES.has(index.pixel.transferSyntaxUid);
  if (!index.complete && !cutVideo && !arriving) {
    // An encapsulated value that doesn't start with an item is malformed, not cut short.
    return unreadable(encapsulated && index.unsupported && !index.fragments ? "unparseable" : "truncated");
  }

  // readJson's own reference: an encapsulated value without its Sequence Delimitation Item.
  const pixelRef = { offset: index.valueOffset, length: encapsulated && index.complete ? Math.max(0, index.valueLength - 8) : index.valueLength };
  let metadata;
  try {
    if (pixelRef.length <= SMALL_PIXEL_DATA_BYTES && size <= opts.wholeReadMaxBytes && !arriving) {
      // Tiny Pixel Data comes inline in readJson: the (small) file is read whole, as readJson reads it.
      metadata = JSON.parse(env.wasm.readJson(toBytes(env.readWhole(item.readable))));
    } else {
      // The header bytes alone read as the whole file does, without Pixel Data: added as readJson's own reference.
      metadata = headerMetadata || JSON.parse(env.wasm.readJson(index.header));
      metadata.PixelData = { BulkDataURI: `?offset=${pixelRef.offset}&length=${pixelRef.length}` };
    }
  } catch (error) {
    throwReadFailure(error);
    return unreadable("unparseable");
  }
  const facts = D.factsFromMetadata(metadata);
  if (facts.sopClass === MEDIA_STORAGE_DIRECTORY) return dicomdirResult(base, item, source, env.wasm);
  if (!facts.study || !facts.series || !facts.sop) return unreadable("missing_uids");
  return {
    ...base,
    kind: "dicom",
    size,
    facts: entryFacts(facts),
    metadata,
    frameIndex: from === "cache" ? index : toCachedFrameIndex(index, env.wasm.version()),
    frameIndexFrom: from,
    ...more,
  };
}

/** The whole-read bound of a header/frame op's options: wholeReadMaxBytes, or its alias maxInMemoryBytes (default 1 GiB). */
export function wholeReadLimit(opts = {}) {
  for (const value of [opts.wholeReadMaxBytes, opts.maxInMemoryBytes]) if (Number(value) > 0) return Number(value);
  return WHOLE_READ_MAX_BYTES;
}

/**
 * One file's header (item: {id, path, readable: WorkerReadable, size?, lastModified?, cachedIndex?}): `{id, path, kind, ...}`,
 * kind
 *   "dicom"      {size, facts, metadata, frameIndex, frameIndexFrom}
 *                  metadata: dcmnorm's flat readJson of the file (header read only; Pixel Data as the BulkDataURI readJson
 *                  gives it). frameIndex: a CachedFrameIndex (frame-index-cache.js: indexFrames' result without its header
 *                  bytes) for a Part 10 file with Pixel Data that indexFrames reads, else null; frameIndexFrom "cache"
 *                  (item.cachedIndex, checked against the file) | "scan" | null.
 *   "dicomdir"   {listed: [normalized paths]}
 *   "slide"      {size, format, layout, instances: [{facts, metadata, slide}]}
 *                  a vendor whole slide file (slide-file.js readSlideHeader): one series of the viewer's own instances
 *   "skipped"    {skip: kind}               not DICOM (sources.js kindOf)
 *   "unreadable" {reason}                   truncated | unparseable | too_big | missing_uids | unreadable | not_a_slide
 *                                           (a TIFF that is no slide) | slide_unreadable | slide_unsupported
 * env: {wasm (loaded dcmnorm-wasm), syncSource(readable) -> {size, read(offset, length)}, readWhole(readable) -> Uint8Array}.
 * opts: {wholeReadMaxBytes (maxInMemoryBytes: its alias; default WHOLE_READ_MAX_BYTES), window?, useOffsetTables? (true)}.
 * Only a file with no File Meta, a deflated one or one without Pixel Data is read whole (bounded by wholeReadMaxBytes).
 * A Part 10 file that is still arriving (source.available < size) is "dicom" as soon as its header is here: its frameIndex is
 * then incomplete (`complete: false`, the spans of the first whole frames), with {needBytes, resume?}: the prefix that says
 * more, and what item.resume takes to go on from here. One whose frames can't be told yet is {kind: "pending", needBytes}.
 * Throws DV_DATA_PENDING (worker-readable.js) when it needs bytes of a file that is still arriving, DV_STORAGE_FAILED when the
 * storage fails to give them.
 */
export function readFileHeader(item, env, opts = {}) {
  const wholeReadMaxBytes = wholeReadLimit(opts);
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
  } catch (error) {
    throwReadFailure(error);
    return unreadable("unreadable");
  }
  if (S.isDicomdirName(path)) return dicomdirResult(base, item, source, env.wasm);
  const sniffed = D.sniff(head);
  if (!sniffed) {
    // A vendor slide file (slide-file.js); a TIFF that is none is listed as not opened, with why.
    const slide = readSlideHeader(item, env, source, head);
    if (slide) return slide;
    return { ...base, kind: "skipped", skip: S.kindOf(path) };
  }
  // dcmnorm reads a deflated file, or one without File Meta, in full.
  const deflated = sniffed === "part10" && metaTransferSyntax(head) === D.DEFLATED;
  if (sniffed === "part10" && !deflated) {
    const indexed = indexedHeader(item, env, source, size, base, { ...opts, wholeReadMaxBytes });
    if (indexed) return indexed;
  }

  // The header path without a frame index: no File Meta, deflated, no Pixel Data, or a file indexFrames refused.
  if ((sniffed === "raw" || deflated) && size > wholeReadMaxBytes) return unreadable("too_big");
  let doc;
  try {
    doc = D.readHeader(source, env.wasm);
  } catch (error) {
    throwReadFailure(error);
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
      if (size > wholeReadMaxBytes) return unreadable("too_big");
      metadata = JSON.parse(env.wasm.readJson(toBytes(env.readWhole(readable))));
      // A deflated file's Pixel Data comes inline: not kept in the metadata (the viewer never reads it).
      const inline = metadata.PixelData && metadata.PixelData.InlineBinary;
      if (typeof inline === "string" && inline.length > MAX_INLINE_PIXEL_DATA_CHARS) delete metadata.PixelData;
    }
  } catch (error) {
    throwReadFailure(error);
    return unreadable("unparseable");
  }
  return { ...base, kind: "dicom", size, facts: entryFacts(facts), metadata, frameIndex: null, frameIndexFrom: null };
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
 * patientKey, facts, modalities, instances: [{id, path, readable, size, sop, series, frames, ts, metadata, frameIndex, lastModified,
 * slide? (an instance of a vendor slide file: {level} | {extra}, and file: {key, name, format, layout})}]}), files:
 * Map(id -> readable), unreadable: [{path, reason (readFileHeader's; "pending": still arriving; "storage": DV_STORAGE_FAILED)}], skipped: {byKind}, warnings: [{code, count}], dicomdir: null |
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
      items.push({ id: String(items.length), path: entry.path, readable, size: entry.size, lastModified: entry.lastModified });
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
  const lastModifiedOf = new Map(items.map((item) => [item.id, item.lastModified]));
  const studies = new Map();
  const patients = new Map();
  const sops = new Set();
  const unreadable = [];
  const seenPaths = [];
  let dicomdirs = 0;
  const studyOf = (f) => {
    let study = studies.get(f.study);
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
    return study;
  };
  // A vendor slide file: one series of instances that are not files of their own. Each is a record with an id and a
  // path of its own (`<id>:<n>`, `<path>#<n>`) over the file's readable; `slide` says where in the file it is.
  const slideRun = Math.random().toString(36).slice(2);
  const addSlide = (r) => {
    const first = r.instances[0].facts;
    const known = studies.get(first.study);
    if (known && known.patientKey !== patientKeyOf(first)) {
      warn.add("study_patient_conflict");
      return;
    }
    if (r.instances.some((inst) => sops.has(inst.facts.sop))) {
      warn.add("duplicate_sop");
      return;
    }
    const study = studyOf(first);
    // The worker keeps the file open by this key: never the same for two files, or two opens of one.
    const file = { key: `${slideRun}:${r.id}`, name: r.path.split("/").pop(), format: r.format, layout: r.layout };
    r.instances.forEach((inst, n) => {
      const f = inst.facts;
      sops.add(f.sop);
      if (f.modality) study.modalities.add(f.modality);
      const id = `${r.id}:${n}`;
      files.set(id, files.get(r.id));
      study.instances.push({ id, path: `${r.path}#${n}`, readable: files.get(r.id), size: r.size, sop: f.sop, series: f.series, frames: f.frames, ts: f.ts, metadata: inst.metadata, frameIndex: null, lastModified: lastModifiedOf.get(r.id), slide: { ...inst.slide, file } });
    });
  };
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
    if (r.kind === "pending") {
      unreadable.push({ path: r.path, reason: "pending" });
      continue;
    }
    if (r.kind === "unreadable") {
      unreadable.push({ path: r.path, reason: r.reason });
      continue;
    }
    if (r.kind === "slide") {
      seenPaths.push(normPath(r.path));
      addSlide(r);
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
    if (!study) study = studyOf(f);
    if (f.modality && !study.modalities.has(f.modality)) study.modalities.add(f.modality);
    study.instances.push({ id: r.id, path: r.path, readable: files.get(r.id), size: r.size, sop: f.sop, series: f.series, frames: f.frames, ts: f.ts, metadata: r.metadata, frameIndex: r.frameIndex || null, lastModified: lastModifiedOf.get(r.id) });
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
