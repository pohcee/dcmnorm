// The objects module bridge: registers globalThis.DVObjects for the classic scripts. Later tasks add their builders here.
import { initObjects, encodeObject } from "./encode.js";
import { studyFacts, latestOwn, markerOf, recordsOf, seriesUidFor, nextInstanceNumber } from "./common.js";

globalThis.DVObjects = { initObjects, encodeObject, studyFacts, latestOwn, markerOf, recordsOf, seriesUidFor, nextInstanceNumber };

export { initObjects, encodeObject, studyFacts, latestOwn, markerOf, recordsOf, seriesUidFor, nextInstanceNumber };
