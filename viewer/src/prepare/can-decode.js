// Whether an object can be shown, from its header alone (docs/viewer-host-contract.md 12): asked of dcmnorm-wasm's own
// list of transfer syntaxes, so it changes with the build and not here.

import { VIDEO_TRANSFER_SYNTAXES } from "../core/decode/video-ops.js";
import { CODEC_UNSUPPORTED } from "../errors.js";

const TRANSFER_SYNTAX = "00020010";
const AVAILABLE_TRANSFER_SYNTAX = "00083002";
const ROWS = "00280010";
const COLUMNS = "00280011";
const BITS_ALLOCATED = "00280100";
const PHOTOMETRIC = "00280004";
// The most bits a stored sample may take. Uncompressed gray may have 32 (a dose grid): its texture's samples are 16 bits all the same.
const MAX_BITS_ALLOCATED = 16;

/** The first value of an element of DICOM JSON (PS3.18 F.2), or null. Tags are written in either case. */
export function valueOf(dicom, tag) {
  const element = dicom && (dicom[tag] || dicom[tag.toLowerCase()]);
  const value = element && Array.isArray(element.Value) ? element.Value[0] : undefined;
  return value === undefined ? null : value;
}

const uid = (value) => String(value == null ? "" : value).replace(/\0+$/, "").trim();

/** An object's transfer syntax: what is known of it apart from the header, else what the header says; "" if neither. */
export const transferSyntaxOf = (dicom, known) =>
  uid(known) || uid(valueOf(dicom, TRANSFER_SYNTAX)) || uid(valueOf(dicom, AVAILABLE_TRANSFER_SYNTAX));

/**
 * canDecode(header, transferSyntax?) over a loaded dcmnorm-wasm -> true | {code: "DV_CODEC_UNSUPPORTED", detail: the
 * transfer syntax}. `header`: the object's DICOM JSON, which has no File Meta as a rule: `transferSyntax` (an
 * InstanceState's) says it then. An object without pixels only has to be readable. True too when nothing says what the
 * transfer syntax is.
 */
export function canDecodeWith(wasm) {
  const known = new Map(wasm.listTransferSyntaxes().map((ts) => [ts.uid, ts]));
  return function canDecode(header, transferSyntax) {
    const ts = transferSyntaxOf(header, transferSyntax);
    if (!ts) return true;
    const refused = { code: CODEC_UNSUPPORTED, detail: ts };
    const syntax = known.get(ts);
    if (!syntax || !syntax.canReadDataset) return refused;
    if (!(Number(valueOf(header, ROWS)) > 0 && Number(valueOf(header, COLUMNS)) > 0)) return true;
    const encapsulated = syntax.encapsulatedPixelData || VIDEO_TRANSFER_SYNTAXES.has(ts);
    if (encapsulated && !syntax.canDecodePixelData) return refused;
    const bits = Number(valueOf(header, BITS_ALLOCATED));
    const isGray = /^MONOCHROME/.test(String(valueOf(header, PHOTOMETRIC) || "MONOCHROME2").trim());
    return bits > MAX_BITS_ALLOCATED && !(bits === 32 && isGray && !encapsulated) ? refused : true;
  };
}
