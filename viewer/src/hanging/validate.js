// validate and describe: a hanging protocol checked, and put into words, without a viewer.
import { protocolChecks } from "./checks.js";
import { hanging } from "./rules.js";

export const { validate, describe } = protocolChecks(hanging);
