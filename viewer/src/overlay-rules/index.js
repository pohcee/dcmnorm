// The rules of the text on the images without a viewer (docs/viewer.md "Text on the images"): for a host's page, worker or Node
// server that keeps rules, checks them or shows what they give. No DOM, no request.
import { hanging } from "../hanging/rules.js";
import { rolesOf } from "./roles.js";

export { ATTRIBUTES } from "./attributes.js";
export { LIMITS, STUDY_ROLES, VIEWS, validate } from "./check.js";
export { DEFAULT_RULES, EXAMPLES, VALUES } from "./defaults.js";
export { resolve } from "./resolve.js";
/** What a study is beside the open one, for `resolve`'s image. */
export const studyRole = rolesOf(hanging);
export { FEATURES } from "../features.js";
