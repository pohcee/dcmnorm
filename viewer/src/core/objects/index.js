// The objects module bridge: registers globalThis.DVObjects for the classic scripts. Later tasks add their builders here.
import { initObjects, encodeObject, readDataset } from "./encode.js";
import {
  studyFacts, latestOwn, ownInForce, ownObjects, replacedOwn, forgetScan, markerOf, recordsOf, seriesUidFor,
  nextInstanceNumber,
} from "./common.js";
import { planMeasurementGsps, measurementGspsSkip, measurementShapes, measurementText } from "./gsps.js";
import { buildKos, resolveKosReferences } from "./kos.js";
import { buildSecondaryCapture } from "./sc.js";
import { buildRegistration, regSetOf } from "./reg.js";
import { buildSegmentation, isWithoutImages } from "./seg.js";
import { buildStructureSet } from "./rtstruct.js";
import { buildAnnotations } from "./ann.js";
import { buildSurfaces } from "./surface.js";
import { buildParametricMap } from "./pm.js";
import { buildReportSr } from "./sr.js";
import { buildSlideSr, slideMeasurementSkip, countsIn, regionContains, SLIDE_SET } from "./slide-sr.js";
import { buildMeasurementReport, hasReportValue, MEASUREMENT_REPORT_SET } from "./measurement-report.js";
import { buildColourState, colourSetOf } from "./colour-state.js";
import { buildHangingProtocol, parseHangingProtocol } from "./hanging-protocol.js";
import { renderReportPdf, buildEncapsulatedPdf } from "./pdf.js";

globalThis.DVObjects = {
  initObjects, encodeObject, readDataset, studyFacts, latestOwn, ownInForce, ownObjects, replacedOwn, forgetScan, markerOf,
  recordsOf, seriesUidFor, nextInstanceNumber, planMeasurementGsps, measurementGspsSkip, measurementShapes,
  measurementText, buildKos, resolveKosReferences, buildSecondaryCapture, buildRegistration, regSetOf, buildSegmentation, isWithoutImages, buildStructureSet, buildAnnotations, buildSurfaces, buildParametricMap, buildReportSr, renderReportPdf,
  buildEncapsulatedPdf, buildSlideSr, slideMeasurementSkip, countsIn, regionContains, SLIDE_SET,
  buildHangingProtocol, parseHangingProtocol, buildMeasurementReport, hasReportValue, MEASUREMENT_REPORT_SET, buildColourState, colourSetOf,
};

export {
  initObjects, encodeObject, readDataset, studyFacts, latestOwn, ownInForce, ownObjects, replacedOwn, forgetScan, markerOf,
  recordsOf, seriesUidFor, nextInstanceNumber, planMeasurementGsps, measurementGspsSkip, measurementShapes,
  measurementText, buildKos, resolveKosReferences, buildSecondaryCapture, buildRegistration, regSetOf, buildSegmentation, isWithoutImages, buildStructureSet, buildAnnotations, buildSurfaces, buildParametricMap, buildReportSr, renderReportPdf,
  buildEncapsulatedPdf, buildSlideSr, slideMeasurementSkip, countsIn, regionContains, SLIDE_SET,
  buildHangingProtocol, parseHangingProtocol, buildMeasurementReport, hasReportValue, MEASUREMENT_REPORT_SET, buildColourState, colourSetOf,
};
