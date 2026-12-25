// The objects module bridge: registers globalThis.DVObjects for the classic scripts. Later tasks add their builders here.
import { initObjects, encodeObject } from "./encode.js";
import {
  studyFacts, latestOwn, ownInForce, ownObjects, replacedOwn, forgetScan, markerOf, recordsOf, seriesUidFor,
  nextInstanceNumber,
} from "./common.js";
import { planMeasurementGsps, measurementGspsSkip, measurementShapes, measurementText } from "./gsps.js";
import { buildKos, resolveKosReferences } from "./kos.js";
import { buildSecondaryCapture } from "./sc.js";
import { buildRegistration, regSetOf } from "./reg.js";
import { buildReportSr } from "./sr.js";
import { buildSlideSr, slideMeasurementSkip, countsIn, regionContains, SLIDE_SET } from "./slide-sr.js";
import { renderReportPdf, buildEncapsulatedPdf } from "./pdf.js";

globalThis.DVObjects = {
  initObjects, encodeObject, studyFacts, latestOwn, ownInForce, ownObjects, replacedOwn, forgetScan, markerOf,
  recordsOf, seriesUidFor, nextInstanceNumber, planMeasurementGsps, measurementGspsSkip, measurementShapes,
  measurementText, buildKos, resolveKosReferences, buildSecondaryCapture, buildRegistration, regSetOf, buildReportSr, renderReportPdf,
  buildEncapsulatedPdf, buildSlideSr, slideMeasurementSkip, countsIn, regionContains, SLIDE_SET,
};

export {
  initObjects, encodeObject, studyFacts, latestOwn, ownInForce, ownObjects, replacedOwn, forgetScan, markerOf,
  recordsOf, seriesUidFor, nextInstanceNumber, planMeasurementGsps, measurementGspsSkip, measurementShapes,
  measurementText, buildKos, resolveKosReferences, buildSecondaryCapture, buildRegistration, regSetOf, buildReportSr, renderReportPdf,
  buildEncapsulatedPdf, buildSlideSr, slideMeasurementSkip, countsIn, regionContains, SLIDE_SET,
};
