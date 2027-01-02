// The checks of a reading protocol on a viewer's page, with the hanging rules that page has (src/viewer/hanging-protocol.js).
import { protocolChecks } from "../hanging/checks.js";
import { readingChecks } from "./check.js";

let checks = null;
const validateHanging = (protocol) => (checks ||= protocolChecks(globalThis.DV.hangingRules)).validate(protocol); // asked late: this file loads before them

export const { validate, read } = readingChecks(validateHanging);
