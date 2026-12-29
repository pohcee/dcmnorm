// The studies in files of a bucket: nothing but the files says which study they are of, so the first bytes of each are read, and are not asked for again when
// the study is opened.
import { readFile } from "../buckets.js";
import { readHead } from "../file-head.js";

const HEAD = 65536;
const MOST_HEAD = 256 * HEAD; // of a header that goes on: four times as much each time
const REQUESTS = 16;

const textOf = (dicom, tag) => {
  const [value] = (dicom[tag] && dicom[tag].Value) || [];
  return value === undefined || value === null ? "" : String(typeof value === "object" ? value.Alphabetic || "" : value);
};

// {sop, sopClass, transferSyntax, dicom, blob}, or null for a file that isn't DICOM.
async function knownOf(wasm, file, options) {
  if (file.size < 132) return null;
  let blob = new Blob([]);
  for (let length = HEAD; ; length *= 4) {
    blob = new Blob([blob, await readFile(file, blob.size, Math.min(length, file.size), options)]);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (String.fromCharCode(...bytes.subarray(128, 132)) !== "DICM") return null;
    const isAll = blob.size === file.size;
    let known;
    try {
      known = readHead(wasm, bytes, isAll);
    } catch {
      return null; // a DICOMDIR, or damaged
    }
    if (known.dicom || isAll || length >= MOST_HEAD) return known.dicom ? { ...known, blob } : null;
  }
}

/**
 * -> {studies: [{study, date, description, patient, name, modalities, images, bytes, series: as file-study.js takes them}], other: how many files are no DICOM
 * image or report}. onRead(n): how many files have been read; it isn't called any more once
 * `signal` aborts or a file can't be read, which ends the others.
 */
export async function studiesIn(files, { wasm, onRead = () => {}, signal, ...options }) {
  const failure = new AbortController();
  const ended = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
  const studies = new Map();
  let other = 0;
  let read = 0;
  const left = [...files];
  const work = async () => {
    for (let file = left.shift(); file; file = left.shift()) {
      const known = await knownOf(wasm, file, { ...options, signal: ended });
      ended.throwIfAborted();
      onRead((read += 1));
      const study = known && textOf(known.dicom, "0020000D");
      if (!study) {
        other += 1;
        continue;
      }
      const { dicom } = known;
      if (!studies.has(study)) {
        studies.set(study, {
          study, date: textOf(dicom, "00080020"), description: textOf(dicom, "00081030"), patient: textOf(dicom, "00100020"), name: textOf(dicom, "00100010"), series: new Map(),
        });
      }
      const { series } = studies.get(study);
      const uid = textOf(dicom, "0020000E");
      if (!series.has(uid)) series.set(uid, { uid, modality: textOf(dicom, "00080060"), name: textOf(dicom, "0008103E"), objects: 0, bytes: 0, own: [] });
      const one = series.get(uid);
      one.objects += 1;
      one.bytes += file.size;
      one.own.push({ ...file, known });
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(REQUESTS, files.length) }, work));
  } catch (error) {
    failure.abort();
    throw error;
  }
  return {
    other,
    studies: [...studies.values()].map((found) => {
      const series = [...found.series.values()].map(({ own, ...one }) => ({ ...one, files: async () => own }));
      const sum = (name) => series.reduce((n, one) => n + one[name], 0);
      return { ...found, series, modalities: [...new Set(series.map(({ modality }) => modality))].filter(Boolean).sort(), images: sum("objects"), bytes: sum("bytes") };
    }).sort((a, b) => (a.date < b.date ? 1 : -1)),
  };
}
