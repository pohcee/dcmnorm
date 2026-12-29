// What an extension is told of a measurement (docs/viewer-host-contract.md section 9.3, AnnotationSummary): the viewer's
// record (src/viewer/measurements.js) as values with their units, where it is, and which presentation state it is saved in.
//
//   createAnnotations({ DV }) -> (record) -> AnnotationSummary
//   createContent({ DV, summary }) -> (records, { ids?, coordinates3d? }) -> AnnotationContent: DICOM content for a host's own report
//
// The numbers are those of the image that is here now, or there are none and `state` says why:
//   ready      they are
//   waiting    the image, or a correction of it, hasn't come yet; or it came in the place of another one, and the reader
//              hasn't seen the measurement on it
//   withdrawn  the image was taken back or removed
//   replaced   the image is another one now, which is still to come; or its pixel spacing isn't the one that it was
//              measured with any more
//   failed     the image can't be loaded
// `value` is the viewer's text, whatever the state is. `shown` is a number as that text and the label on the image have it: made by
// the same functions (measurements.js shownValue, shownStatistics), so that what a host writes down is what the reader sees.
import { saveView } from "./saved-view.js";
import { trackingUidOf } from "../core/objects/common.js";
import { measurementContent } from "../core/objects/measurement-report.js";

/** UCUM, as in the viewer's own reports (src/core/objects/sr.js). Of pixel values: measurements.js statisticsOf. */
const UNITS = { mm: "mm", mm2: "mm2", cm: "cm", cm2: "cm2", um: "um", um2: "um2", deg: "deg", px: "{pixels}", px2: "{square pixels}" };
const NAMES = { length: "length", angle: "angle", cobb: "angle", ellipse: "area", rect: "area", freehand: "area", polygon: "area" };

const firstOf = (value) => String(Array.isArray(value) ? (value[0] ?? "") : (value ?? "")).split("\\")[0].trim();
const round = (v) => Math.round(v * 1000) / 1000 + 0; // µm; no -0

export function createAnnotations({ DV, measurements = () => globalThis.DVMeasurements }) {
  const places = new WeakMap(); // record -> { points, metadata, image, patient }: an outline has hundreds of points

  // The instances a measurement is on: its image, or for a plane all of the series.
  function instancesOf(record, entry) {
    if (record.space !== "patient") return [record.sopUid];
    const series = ((entry && entry.seriesList) || []).filter((s) => s.seriesInstanceUID === record.seriesUid);
    return series.flatMap((s) => (s.instances || []).map((i) => i.sopInstanceUID));
  }

  // What lengths on the image are measured by now; null where that isn't one image's header: in a plane, on a slide.
  const scaleOf = (record, metadata) =>
    record.space === "patient" || record.space === "slide"
      ? null
      : measurements().resolveCalibration(metadata, { frameIndex: record.frameIndex || 0, points: record.points });

  function isOtherScale(record, metadata) {
    const scale = record.type === "arrow" || record.type === "text" ? null : scaleOf(record, metadata);
    return !!scale && !measurements().isSameCalibration(record.cal, scale);
  }

  function stateOf(record, sops, metadata) {
    const source = DV.studySource;
    const says = !!source && typeof source.instanceState === "function";
    const states = says ? sops.map((sop) => source.instanceState(record.studyUid, sop)) : [];
    const has = (state) => states.some((s) => !!s && s.state === state);
    // Of a plane, an image that was removed is none of the volume any more.
    if (says && states.every((s) => !s || s.state === "removed")) return "withdrawn";
    if (has("failed")) return "failed";
    const coming = states.filter((s) => s && s.state === "arriving");
    if (coming.length) return coming.some((s) => s.replaced) ? "replaced" : coming.some((s) => s.withdrawn) ? "withdrawn" : "waiting";
    const arrival = DV.studyArrival;
    if (!metadata || (arrival && sops.some((sop) => arrival.isBehind(record.studyUid, sop)))) return "waiting";
    if (record.outdated) return "waiting";
    return isOtherScale(record, metadata) ? "replaced" : "ready";
  }

  function statisticsOf(record, metadata) {
    const found = measurements().statisticsOf(record, metadata);
    if (!found) return { state: record.statsState === "unavailable" || record.space === "slide" || record.allFrames ? "unavailable" : "waiting" };
    const { mean, sd, min, max, n, ucum, approximate, clipped } = found;
    const shown = measurements().shownStatistics(found);
    return { state: "ready", mean, sd, min, max, count: n, unit: ucum, shown, ...(approximate ? { approximate } : {}), ...(clipped ? { clipped } : {}) };
  }

  // Its points in the patient, or null without a frame of reference.
  function patientOf(record, metadata) {
    const frameOfReference = firstOf(metadata.FrameOfReferenceUID);
    if (!frameOfReference) return null;
    const { outlinePoints, planeCoords } = measurements();
    const given = (points) => ({ frameOfReference, points: points.map((p) => p.map(round)) });
    if (record.space === "patient") {
      const { plane } = record;
      if (!plane || !plane.origin) return given(record.points);
      const at = { origin: plane.origin, rowDir: DV.mprNormalize(plane.rowDir), colDir: DV.mprNormalize(plane.colDir) };
      const back = ([u, v]) => DV.mprAdd(at.origin, DV.mprAdd(DV.mprScale(at.rowDir, u), DV.mprScale(at.colDir, v)));
      const square = { colMm: 1, rowMm: 1 };
      return given(outlinePoints(record.type, planeCoords(record.points, at), square).map(back));
    }
    if (record.allFrames) return null; // each frame may be another place
    const { iop, ipp, spacing } = DV.plgFrameGeometry(metadata, record.frameIndex || 0);
    const numbers = [iop.slice(0, 6), ipp.slice(0, 3), spacing.slice(0, 2)].map((list) => list.map(Number));
    const isPlaced = numbers.every((list, i) => list.length === [6, 3, 2][i] && list.every(Number.isFinite));
    if (!isPlaced || !numbers[2].every((mm) => mm > 0)) return null;
    const [directions, origin, [rowMm, colMm]] = numbers;
    const basis = {
      mode: "2d",
      origin,
      rowDir: DV.mprNormalize(directions.slice(0, 3)),
      colDir: DV.mprNormalize(directions.slice(3)),
      mmPerPxCol: colMm,
      mmPerPxRow: rowMm,
    };
    const points = outlinePoints(record.type, record.points, { colMm, rowMm });
    return given(points.map(([x, y]) => DV.plgPatientPointFromPixel(basis, x, y)));
  }

  // Its points on the image, in pixels from the first one's outer corner: those that patientOf has, in the same order.
  const imageOf = (record) => {
    const { outlinePoints, UNCALIBRATED } = measurements();
    return record.space === "patient" ? null : outlinePoints(record.type, record.points, record.cal || UNCALIBRATED).map((p) => p.map(round));
  };

  function placeOf(record, metadata) {
    const isWhole = record.points.length >= (record.type === "rect" || record.type === "ellipse" ? 2 : 1);
    if (!isWhole) return {};
    const kept = places.get(record);
    if (kept && kept.points === record.points && kept.metadata === metadata) return kept;
    const place = { points: record.points, metadata, image: imageOf(record), patient: patientOf(record, metadata) };
    places.set(record, place);
    return place;
  }

  // The plane it was drawn in, to be opened again, with the image that was under it (which volume of the series, where it has
  // several), when the record has it. What was fused over it isn't known of it.
  function viewOf(record, metadata) {
    if (!record.view || !record.view.mpr) return null;
    const { studyUid: study, seriesUid: series, view, planeSop: sop = null } = record;
    return saveView({ study, series, sop, view, frameOfReference: firstOf(metadata.FrameOfReferenceUID) });
  }

  function valueOf(record, values) {
    const { text, value, unit } = measurements().shownValue(values);
    return { name: NAMES[record.type], value: values.value, unit: UNITS[values.unit], shown: { text, value, unit: UNITS[unit] } };
  }

  return function summary(record) {
    const { TOOLS, isRoi, isAtDetector, computeValues, describe } = measurements();
    const isImage = !!record.sopUid && record.space !== "patient";
    const entry = DV.studyStore && DV.studyStore.getEntry(record.studyUid);
    const sops = instancesOf(record, entry);
    const metadataOf = (sop) => (entry ? DV.findInstanceMetadataInStudy(entry.metadata, record.seriesUid, sop) : null);
    const metadata = isImage ? metadataOf(record.sopUid) : sops.map(metadataOf).find(Boolean) || null;
    const state = stateOf(record, sops, metadata);
    const isReady = state === "ready";
    const kind = isRoi(record.type) ? "region" : TOOLS[record.type].kind || "mark";
    const values = isReady ? computeValues(record) : null;
    const atDetector = values && values.unit !== "deg" && isImage && isAtDetector(record, metadata);
    const view = isReady && record.space === "patient" ? viewOf(record, metadata) : null;
    const { image, patient } = isReady ? placeOf(record, metadata) : {};
    return {
      id: record.id,
      type: record.type,
      kind,
      study: record.studyUid,
      series: record.seriesUid,
      ...(isImage ? { sop: record.sopUid } : {}),
      ...(isImage && record.allFrames ? { allFrames: true } : isImage && record.frameCount > 1 ? { frame: record.frameIndex + 1 } : {}),
      ...(record.text ? { text: record.text } : {}),
      ...(record.extension ? { extension: record.extension, ...(record.label ? { label: record.label } : {}) } : {}),
      ...(record.extension && isImage ? { made: record.points } : {}),
      value: describe(record, metadata).short,
      state,
      values: values ? [valueOf(record, values)] : [],
      ...(atDetector ? { atDetector: true } : {}),
      ...(kind === "region" ? { statistics: isReady ? statisticsOf(record, metadata) : { state } } : {}),
      ...(image ? { points: image } : {}),
      ...(patient ? { patient } : {}),
      ...(view ? { view } : {}),
      ...(record.gsps ? { presentationState: record.gsps } : {}),
      // A count point is reported with the others of its class, under the class's.
      ...(record.type === "count" ? {} : { trackingUid: trackingUid(record) }),
    };
  };
}

const trackingUid = ({ studyUid, seriesUid, id, uid }) => trackingUidOf({ study: studyUid, series: seriesUid, id, uid });

/** Only numbers of images that are here: one whose `state` isn't "ready" is left out, with that as the reason. */
export function createContent({ DV, summary, measurements = () => globalThis.DVMeasurements, saving = () => globalThis.DVMeasurementSave }) {
  function requestOf(record, said) {
    const metadata = record.sopUid ? DV.findInstanceMetadataInStudy(DV.studyStore.getEntry(record.studyUid).metadata, record.seriesUid, record.sopUid) : null;
    const { id, type, seriesUid: series, modality } = record;
    const own = record.space === "patient" ? { id, type, series, modality, patient: said.patient } : saving().toRequestMeasurement(record, metadata);
    const values = measurements().computeValues(record);
    const found = measurements().statisticsOf(record, metadata || undefined);
    return {
      ...own,
      label: record.label ? record.label.name : said.value,
      uid: trackingUid(record),
      ...(values && record.space !== "slide" ? { value: values.value, unit: values.unit } : {}),
      ...(found ? { stats: found } : {}),
    };
  }

  return function content(records, { ids, coordinates3d }) {
    const skipped = [];
    const list = [];
    const wanted = ids ? ids.map((id) => records.find((r) => r.id === id) || { id }) : records.filter((r) => !r.readOnly && !r.extension);
    for (const record of wanted) {
      const said = record.type ? summary(record) : { state: "not-here" };
      if (said.state === "ready") list.push(requestOf(record, said));
      else skipped.push({ id: record.id, reason: said.state });
    }
    const study = list.length ? wanted.find((r) => r.studyUid).studyUid : "";
    const made = measurementContent(list, { study, coordinates3d });
    return { ...made, skipped: [...skipped, ...made.skipped] };
  };
}
