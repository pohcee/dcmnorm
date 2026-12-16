// Index entries ({kind: "dicom", facts, metadata, ...}, file-index.js readFileHeader) from a header that the file did
// not give, or not alone. Registers nothing: the headless preparer loads it.

import * as D from "../import/dicom.js";
import { flatFromDicomJson, mergeHeader } from "./dicom-json.js";

const FACT_KEYS = [
  "study", "series", "sop", "sopClass", "modality", "patientId", "patientName", "issuer", "birthDate", "studyDate",
  "studyTime", "studyDescription", "frames", "ts",
];

/** The facts of an index entry out of those of a header. */
export function entryFacts(facts) {
  const out = {};
  for (const key of FACT_KEYS) out[key] = facts[key];
  return out;
}

/**
 * An index entry from a header without its file: the result readFileHeader gives for a file, from the flat metadata of
 * a host's DICOM JSON (flatFromDicomJson; mergeHeader once the file's is known) for item {id, path, size?}. The same
 * `{kind: "dicom", facts, metadata, frameIndex: null}` that indexFiles groups, or `{kind: "unreadable", reason:
 * "missing_uids"}` when the header lacks a study, series or instance UID. `transferSyntax` is the caller's (the host's
 * storage knows it); without it `facts.ts` is "" until the file says it: a header carries no File Meta.
 */
export function headerResult(item, flat, transferSyntax) {
  const base = { id: item.id, path: item.path };
  const facts = D.factsFromMetadata(flat);
  if (!facts.study || !facts.series || !facts.sop) return { ...base, kind: "unreadable", reason: "missing_uids" };
  facts.ts = transferSyntax || (flat && typeof flat.TransferSyntaxUID === "string" ? facts.ts : "");
  const entry = { ...base, kind: "dicom", size: item.size, facts: entryFacts(facts), metadata: flat };
  return { ...entry, frameIndex: null, frameIndexFrom: null };
}

/**
 * A readFileHeader result with the host's header (DICOM JSON) merged into it (mergeHeader: whose value it is decides);
 * one that isn't "dicom" is returned as it is.
 */
export function withHostHeader(result, dicom, wasm) {
  if (result.kind !== "dicom") return result;
  const { flat, omittedKeys } = flatFromDicomJson(wasm, dicom);
  const metadata = mergeHeader(wasm, flat, result.metadata, omittedKeys);
  return { ...result, facts: entryFacts(D.factsFromMetadata(metadata)), metadata };
}
