// The error codes a host can act on (docs/viewer-host-contract.md section 11 says what each means), in one place. An
// Error has its code as `code`, and for some `detail`. The decode workers' own modules name the two they use
// themselves; test/errors.test.js checks that every code named anywhere is here.

/** The contract's major differs. */
export const CONTRACT_MISMATCH = "DV_CONTRACT_MISMATCH";
/** The browser or the GPU lacks something; `detail` names it. */
export const UNSUPPORTED = "DV_UNSUPPORTED";
/** Thrown by the host from `open`. */
export const STUDY_NOT_FOUND = "DV_STUDY_NOT_FOUND";
/** Thrown by the host from `open`. */
export const ACCESS_DENIED = "DV_ACCESS_DENIED";
/** The host's storage failed; may be retried. */
export const STORAGE_FAILED = "DV_STORAGE_FAILED";
/** A read beyond what has arrived: wait. */
export const DATA_PENDING = "DV_DATA_PENDING";
/** Complete, but can't be read as DICOM. */
export const DATA_DAMAGED = "DV_DATA_DAMAGED";
/** No decoder for it; `detail` is the transfer syntax. */
export const CODEC_UNSUPPORTED = "DV_CODEC_UNSUPPORTED";
/** No decode worker could be started: not the fault of the study or item, may be retried. */
export const WORKERS_UNAVAILABLE = "DV_WORKERS_UNAVAILABLE";
/** A script or the styles of the viewer could not be loaded: the connection's fault, may be retried. */
export const LOAD_FAILED = "DV_LOAD_FAILED";
/** The files are not what their headers said when the item was planned: plan again. */
export const PLAN_MISMATCH = "DV_PLAN_MISMATCH";
/** A prepared asset is cut short or damaged: drop it. */
export const ASSET_INVALID = "DV_ASSET_INVALID";

export const ERROR_CODES = Object.freeze([
  CONTRACT_MISMATCH, UNSUPPORTED, STUDY_NOT_FOUND, ACCESS_DENIED, STORAGE_FAILED, DATA_PENDING, DATA_DAMAGED,
  CODEC_UNSUPPORTED, LOAD_FAILED, WORKERS_UNAVAILABLE, PLAN_MISMATCH, ASSET_INVALID,
]);
