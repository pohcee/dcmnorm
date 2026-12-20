// What an extension is told of a measurement (docs/viewer-host-contract.md section 9.3, AnnotationSummary): the viewer's
// record (src/viewer/measurements.js) as values with their units, and where it is.
//
//   createAnnotations({ DV }) -> (record) -> AnnotationSummary
//
// The numbers are those of the image that is here now, or there are none and `state` says why:
//   ready      they are
//   waiting    the image, or a correction of it, hasn't come yet
//   withdrawn  the image was taken back or removed
//   replaced   the image is another one since, and the reader hasn't seen the measurement on it; or its pixel spacing isn't
//              the one that it was measured with any more
//   failed     the image can't be loaded
// `value` is the viewer's text, whatever the state is.

/** UCUM, as in the viewer's own reports (src/core/objects/sr.js). */
const UNITS = { mm: "mm", mm2: "mm2", um: "um", um2: "um2", deg: "deg", px: "{pixels}", px2: "{square pixels}" };
const HU = "[hnsf'U]";
const SUV = "g/ml{SUVbw}";
const NAMES = { length: "length", angle: "angle", cobb: "angle", ellipse: "area", rect: "area", freehand: "area" };

const firstOf = (value) => String(Array.isArray(value) ? (value[0] ?? "") : (value ?? "")).split("\\")[0].trim();
const round = (v) => Math.round(v * 1000) / 1000 + 0; // µm; no -0
const isNear = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b));

// Whether lengths on the image are still what they were when it was measured.
function isSameScale(record, metadata, resolveCalibration) {
  // (A slide's scale is its pyramid's, not one image's.)
  if (record.type === "arrow" || record.type === "text" || record.space === "slide") return true;
  const none = { calibrated: false, colMm: 1, rowMm: 1 };
  const was = record.cal || none;
  const now = resolveCalibration(metadata, { frameIndex: record.frameIndex || 0, points: record.points });
  return !!was.calibrated === !!now.calibrated && isNear(was.colMm, now.colMm) && isNear(was.rowMm, now.rowMm);
}

export function createAnnotations({ DV, measurements = () => globalThis.DVMeasurements }) {
  const places = new WeakMap(); // record -> { points, metadata, patient }: an outline has hundreds of points

  // The instances a measurement is on: its image, or for a plane all of the series.
  function instancesOf(record, entry) {
    if (record.space !== "patient") return [record.sopUid];
    const series = ((entry && entry.seriesList) || []).filter((s) => s.seriesInstanceUID === record.seriesUid);
    return series.flatMap((s) => (s.instances || []).map((i) => i.sopInstanceUID));
  }

  function stateOf(record, sops, metadata) {
    const source = DV.studySource;
    const gone = record.outdated ? "withdrawn" : "waiting";
    const says = !!source && typeof source.instanceState === "function";
    const states = says ? sops.map((sop) => source.instanceState(record.studyUid, sop)) : [];
    const has = (state) => states.some((s) => !!s && s.state === state);
    // Of a plane, an image that was removed is none of the volume any more.
    if (says && states.every((s) => !s || s.state === "removed")) return "withdrawn";
    if (has("failed")) return "failed";
    const coming = states.filter((s) => s && s.state === "arriving");
    if (coming.length) return coming.some((s) => s.replaced) ? "replaced" : gone;
    const arrival = DV.studyArrival;
    if (!metadata || (arrival && sops.some((sop) => arrival.isBehind(record.studyUid, sop)))) return "waiting";
    const isImage = record.space !== "patient";
    if (record.outdated || (isImage && !isSameScale(record, metadata, measurements().resolveCalibration))) return "replaced";
    return "ready";
  }

  // The unit of the pixel values, and what makes them that: null where none is known.
  function unitOf(record, metadata) {
    const modality = firstOf(metadata.Modality) || record.modality;
    if (modality === "CT") return { unit: /^(HU)?$/i.test(firstOf(metadata.RescaleType)) ? HU : null, factor: 1 };
    const type = firstOf(metadata.SUVType);
    const isBodyWeight = !type || type === "BW"; // what stored SUVs are of
    const { factor } = modality === "PT" && isBodyWeight ? DV.suvBodyWeightFactor(metadata) : {};
    return factor > 0 ? { unit: SUV, factor } : { unit: null, factor: 1 };
  }

  function statisticsOf(record, metadata) {
    const { stats, statsState } = record;
    if (!stats || !Number.isFinite(stats.mean)) return { state: statsState === "unavailable" || record.space === "slide" ? "unavailable" : "waiting" };
    const { unit, factor } = unitOf(record, metadata);
    const [mean, sd, min, max] = [stats.mean, stats.sd, stats.min, stats.max].map((v) => v * factor);
    return { state: "ready", mean, sd, min, max, count: stats.n, unit, ...(stats.approximate ? { approximate: true } : {}) };
  }

  // Its points in the patient, or null without a frame of reference.
  function patientOf(record, metadata) {
    const frameOfReference = firstOf(metadata.FrameOfReferenceUID);
    if (!frameOfReference) return null;
    const { outlinePoints, planeCoords } = measurements();
    const isWhole = record.points.length >= (record.type === "rect" || record.type === "ellipse" ? 2 : 1);
    if (!isWhole) return null;
    const given = (points) => ({ frameOfReference, points: points.map((p) => p.map(round)) });
    if (record.space === "patient") {
      const { plane } = record;
      if (!plane || !plane.origin) return given(record.points);
      const at = { origin: plane.origin, rowDir: DV.mprNormalize(plane.rowDir), colDir: DV.mprNormalize(plane.colDir) };
      const back = ([u, v]) => DV.mprAdd(at.origin, DV.mprAdd(DV.mprScale(at.rowDir, u), DV.mprScale(at.colDir, v)));
      const square = { colMm: 1, rowMm: 1 };
      return given(outlinePoints(record.type, planeCoords(record.points, at), square).map(back));
    }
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

  function placeOf(record, metadata) {
    const kept = places.get(record);
    if (kept && kept.points === record.points && kept.metadata === metadata) return kept.patient;
    const patient = patientOf(record, metadata);
    places.set(record, { points: record.points, metadata, patient });
    return patient;
  }

  return function summary(record) {
    const { TOOLS, isRoi, computeValues, describe } = measurements();
    const isImage = !!record.sopUid && record.space !== "patient";
    const entry = DV.studyStore && DV.studyStore.getEntry(record.studyUid);
    const sops = instancesOf(record, entry);
    const metadataOf = (sop) => (entry ? DV.findInstanceMetadataInStudy(entry.metadata, record.seriesUid, sop) : null);
    const metadata = isImage ? metadataOf(record.sopUid) : sops.map(metadataOf).find(Boolean) || null;
    const state = stateOf(record, sops, metadata);
    const isReady = state === "ready";
    const kind = isRoi(record.type) ? "region" : TOOLS[record.type].kind || "mark";
    const values = isReady ? computeValues(record) : null;
    const patient = isReady ? placeOf(record, metadata) : null;
    return {
      id: record.id,
      type: record.type,
      kind,
      study: record.studyUid,
      series: record.seriesUid,
      ...(isImage ? { sop: record.sopUid } : {}),
      ...(isImage && record.frameCount > 1 ? { frame: record.frameIndex + 1 } : {}),
      ...(record.text ? { text: record.text } : {}),
      value: describe(record).short,
      state,
      values: values ? [{ name: NAMES[record.type], value: values.value, unit: UNITS[values.unit] }] : [],
      ...(values && values.detector && values.unit !== "deg" ? { atDetector: true } : {}),
      ...(kind === "region" ? { statistics: isReady ? statisticsOf(record, metadata) : { state } } : {}),
      ...(patient ? { patient } : {}),
    };
  };
}
