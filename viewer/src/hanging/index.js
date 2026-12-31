// The headless hanging module (docs/viewer-host-contract.md sections 6 and 9.2): the viewer's hanging protocols and
// priors without a viewer, for a host's page, worker or Node server. No DOM, no WebGL, no request. vectors.json beside
// it holds inputs and expected answers, for a host that picks priors with code of its own.
import { hanging } from "./rules.js";

// selectProtocol(study, protocols, related) -> the protocol; study: { modalities, bodyParts, description }, and for a
// protocol for a pair of studies its studyInstanceUID and studyDate, with the patient's other studies as `related`.
// selectPrior(current, related, priors?) -> the prior's row, or null; a study: { studyInstanceUID, studyDate, studyTime,
// studyDescription, modalities, bodyParts?, anatomy?, sides? }; priors: a protocol's own.
// priorRelevance(current, prior, priors?) -> "same" | "near" | "unknown" | "other", which isn't hung by itself.
export const { selectProtocol, selectPrior, priorRelevance } = hanging;
export { validate, describe } from "./validate.js";
export { planOpen } from "./plan-open.js";
// The same list as the viewer's: a worker checks for "mpr-volumes" here, with no document.
export { FEATURES } from "../features.js";
