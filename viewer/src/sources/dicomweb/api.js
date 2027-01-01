// A DICOMweb server (PS3.18): what a search and a study's list ask of it, and its objects as files.
import { ServiceError, json, request } from "../requests.js";

export const PAGE = 25;
const MOST = 5000; // matches that are asked for at a time
const JSON_TYPE = "application/dicom+json";
// The server's own file, as it is stored. Asked in one part as well: a few servers know only that.
const FILE_TYPES = ['multipart/related; type="application/dicom"; transfer-syntax=*', "application/dicom; transfer-syntax=*"];
const BULK_MAX = 1024; // characters of a binary value in base64; a longer one is left out (contract 3.3)

const FIELDS = { modalities: "00080061", description: "00081030", images: "00201208" };

const valuesOf = (dicom, tag) => (dicom[tag] && Array.isArray(dicom[tag].Value) ? dicom[tag].Value.filter((value) => value !== null && value !== undefined) : []);
export function textOf(dicom, tag) {
  const [value] = valuesOf(dicom, tag);
  if (value === undefined) return "";
  return String(typeof value === "object" ? value.Alphabetic || "" : value);
}
const numberOf = (dicom, tag) => Number(textOf(dicom, tag)) || 0;

// No matches are an answer without a body (204) on some servers.
const listed = async (response) => (response.status === 204 ? [] : json(response));
const ask = (server, path, options) => request(`${server.url}${path}`, { signal: options.signal, retryMs: server.retryMs, headers: { Accept: JSON_TYPE }, read: listed });

// Up to `count` matches from `offset` on. A server may give fewer at a time than it is asked for, and needn't say so: only an answer with nothing new is the end.
async function matches(server, path, query, key, count, { offset = 0, ...options }) {
  const found = new Map();
  for (let at = offset; found.size < count; ) {
    query.set("limit", String(Math.min(count - found.size, MOST)));
    if (at) query.set("offset", String(at));
    const some = await ask(server, `${path}?${query}`, options);
    const before = found.size;
    for (const dicom of some) if (!found.has(textOf(dicom, key))) found.set(textOf(dicom, key), dicom);
    if (found.size === before) break;
    at += some.length;
  }
  return [...found.values()].slice(0, count);
}

/**
 * given: {name, patient, accession, from, to}: the patient's name by its beginning, the dates as DICOM DA. -> {studies: [{study, date, description, modalities,
 * patient, name, images}], more}
 */
export async function findStudies(server, given, { offset = 0, ...options } = {}) {
  const query = new URLSearchParams();
  // A server either takes the asterisk or has the fuzzy matching that begins a word with it.
  if (given.name) {
    query.set("PatientName", given.name.includes("*") ? given.name : `${given.name}*`);
    query.set("fuzzymatching", "true");
  }
  if (given.patient) query.set("PatientID", given.patient);
  if (given.accession) query.set("AccessionNumber", given.accession);
  if (given.from || given.to) query.set("StudyDate", given.from === given.to ? given.from : `${given.from || ""}-${given.to || ""}`);
  for (const tag of Object.values(FIELDS)) query.append("includefield", tag);
  const found = await matches(server, "/studies", query, "0020000D", PAGE + 1, { offset, ...options });
  return {
    more: found.length > PAGE,
    studies: found.slice(0, PAGE).map((dicom) => ({
      study: textOf(dicom, "0020000D"), date: textOf(dicom, "00080020"), description: textOf(dicom, FIELDS.description), modalities: valuesOf(dicom, FIELDS.modalities).map(String).sort(),
      patient: textOf(dicom, "00100020"), name: textOf(dicom, "00100010"), images: numberOf(dicom, FIELDS.images),
    })),
  };
}

/** A study's series, for file-study.js -> null: the server has no such study. */
export async function studyOf(server, study, options) {
  const path = `/studies/${encodeURIComponent(study)}`;
  let all;
  try {
    all = await matches(server, `${path}/series`, new URLSearchParams([["includefield", "0008103E"], ["includefield", "00201209"]]), "0020000E", Infinity, options);
  } catch (error) {
    if (error instanceof ServiceError && error.status === 404) return null;
    throw error;
  }
  if (!all.length) return null;
  return {
    summary: {},
    series: all.map((dicom) => {
      const uid = textOf(dicom, "0020000E");
      return {
        uid, modality: textOf(dicom, "00080060"), name: textOf(dicom, "0008103E"), objects: numberOf(dicom, "00201209"), bytes: 0,
        files: async (signal) => (await ask(server, `${path}/series/${encodeURIComponent(uid)}/metadata`, { signal })).map((own) => fileOf(path, uid, own)),
      };
    }),
  };
}

// Without the file's own group and Pixel Data; a value that is elsewhere is said to be left out.
function headerOf(dicom) {
  const out = {};
  for (const [tag, element] of Object.entries(dicom)) {
    if (tag.startsWith("0002") || tag.startsWith("7FE0")) continue;
    const isLeftOut = element.BulkDataURI !== undefined || (typeof element.InlineBinary === "string" && element.InlineBinary.length > BULK_MAX);
    out[tag] = isLeftOut ? { vr: element.vr } : element;
  }
  return out;
}

// A server may leave a long sequence out without a word (Google's does, over 1 MB): the file has it then. A slide whose tiles are all there
// in their order (TILED_FULL) needs none.
const isWhole = (dicom) => !dicom["52009229"] || !!dicom["52009230"] || textOf(dicom, "00209311") === "TILED_FULL";

// About how large a file is, from its pixels: nothing else says it before it is here.
function estimateOf(dicom) {
  const pixels = numberOf(dicom, "00280010") * numberOf(dicom, "00280011") * (numberOf(dicom, "00280008") || 1) * (numberOf(dicom, "00280002") || 1);
  const ratio = textOf(dicom, "00282110") === "01" ? Math.max(1, ...valuesOf(dicom, "00282112").map(Number).filter(Number.isFinite)) : 1;
  return Math.round((pixels * (numberOf(dicom, "00280100") || 8)) / 8 / ratio);
}

function fileOf(path, series, dicom) {
  const sop = textOf(dicom, "00080018");
  const isComplete = isWhole(dicom);
  return {
    name: sop, path: `${path}/series/${encodeURIComponent(series)}/instances/${encodeURIComponent(sop)}`, estimate: estimateOf(dicom),
    known: { sop, sopClass: textOf(dicom, "00080016"), transferSyntax: textOf(dicom, "00020010") || undefined, dicom: isComplete ? headerOf(dicom) : null },
  };
}

/** An object as its file: a Blob. */
export async function readObject(server, { path }, signal) {
  for (const [i, Accept] of FILE_TYPES.entries()) {
    try {
      return await request(`${server.url}${path}`, { signal, retryMs: server.retryMs, headers: { Accept }, read: fileIn });
    } catch (error) {
      const isOther = error instanceof ServiceError && (error.status === 400 || error.status === 406 || error.status === 415);
      if (!isOther || i === FILE_TYPES.length - 1) throw error;
    }
  }
}

async function fileIn(response) {
  const type = response.headers.get("content-type") || "";
  const blob = await response.blob();
  const file = /^multipart\//i.test(type) ? await firstPart(blob, type) : blob;
  const mark = new Uint8Array(await file.slice(128, 132).arrayBuffer());
  if (String.fromCharCode(...mark) !== "DICM") throw new ServiceError("the server's answer is no DICOM file");
  return file;
}

const HEAD = 8192; // bytes in which the first part's headers end
const latin = async (blob) => new TextDecoder("latin1").decode(await blob.arrayBuffer());

// The first part of a multipart answer, without a copy of it: large objects are hundreds of megabytes.
export async function firstPart(blob, type) {
  const [, quoted, plain] = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type) || [];
  const boundary = `--${quoted || plain}`;
  const head = await latin(blob.slice(0, HEAD));
  const start = head.indexOf(boundary);
  const from = head.indexOf("\r\n\r\n", start) + 4;
  if ((!quoted && !plain) || start < 0 || from < 4) throw new ServiceError("the server's answer can't be read");
  const [, length] = /\r\ncontent-length:\s*(\d+)/i.exec(head.slice(start, from)) || [];
  if (length && from + Number(length) <= blob.size) return blob.slice(from, from + Number(length), "application/dicom");
  const tailAt = Math.max(from, blob.size - boundary.length - 64);
  const end = (await latin(blob.slice(tailAt))).lastIndexOf(`\r\n${boundary}`);
  if (end < 0) throw new ServiceError("the file was cut short");
  return blob.slice(from, tailAt + end, "application/dicom");
}
