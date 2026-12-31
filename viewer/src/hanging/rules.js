// The viewer's own hanging rules and series list for the headless module: the same files the viewer's page loads as
// plain scripts. Node gives their module.exports; a browser or a worker runs them as ES modules, where they leave their
// functions on globalThis (DVPrivateTags, DVStudyStoreApi, DVBodyParts, DVHangingRules) and nothing on DV, so that a viewer on the
// same page keeps its own. None of them touches a DOM when it loads.
import "../core/viewer-core/register.js"; // DVSeriesParts, the rule of what a series is listed as, for study-store.js
import "../viewer/private-tags.js"; // before study-store.js, which takes DVPrivateTags as it loads
import * as studyStore from "../viewer/study-store.js";
import "../viewer/body-parts.js"; // before hanging-protocol.js, which takes DVBodyParts as it loads
import * as hangingProtocol from "../viewer/hanging-protocol.js";

export const series = studyStore.default || globalThis.DVStudyStoreApi;
export const hanging = hangingProtocol.default || globalThis.DVHangingRules;
