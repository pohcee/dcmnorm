// The rules of the text on the images without a viewer (docs/viewer.md "Text on the images"): for a host's page, worker or Node
// server that keeps rules, checks them or shows what they give. No DOM, no request.
import { hanging } from "../hanging/rules.js";
import { readSet } from "./check.js";
import { resolve as resolveRight } from "./resolve.js";
import { rolesOf } from "./roles.js";

export { ATTRIBUTES } from "./attributes.js";
export { LIMITS, STUDY_ROLES, VIEWS, validate } from "./check.js";
export { DEFAULT_RULES, EXAMPLES, VALUES } from "./defaults.js";
/** What the corners of a pane have by `sets` ({ org, personal }), which are checked first: what is wrong in them isn't used. */
export function resolve(sets, image, options) {
  const right = (set) => (set === null || set === undefined ? null : readSet(set).set);
  const { org, personal } = sets || {};
  return resolveRight({ org: right(org), personal: right(personal) }, image, options);
}
/** What a study is beside the open one, for `resolve`'s image. */
export const studyRole = rolesOf(hanging);
export { FEATURES } from "../features.js";
