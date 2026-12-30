/**
 * Measurement and annotation toolkit.
 *
 * Tools: length, angle, Cobb angle, ellipse / rectangle / freehand / polygon ROI (area + pixel statistics), arrow, text, and on
 * a slide count points (type "count", record.cls its class 0-3, record.text the class's own name, "" for the default one).
 * A region on a slide shows how many count points of each class are inside it and their density per mm² (countLines).
 * Every pane has one untransformed SVG overlay (.viewer-measurements) drawn in the pane's CSS pixels; shapes are
 * stored in image space and projected through the pane's zoom/pan/rotation/flip on every repaint, so they follow the
 * image and their text stays upright. Records live in the StudyStore (getMeasurementStore) while the study is open,
 * per image and frame (2D) or per MPR plane (patient millimetres); the working set (measurement-save.js and its save hook)
 * autosaves them and Save to study or a sign writes the 2D ones into the study as GSPS (MPR ones stay working copies and in
 * report references). A record of another user (readOnly, from a stored GSPS) is shown but cannot be edited or deleted.
 *
 * Tile mode (tile-mode.js): every cell is measured as its own image. context({ cell }) gives that cell's image or frame
 * a "2d" context whose projection is the cell's (the image fitted in the cell, the grid's shared zoom/pan/rotation/flips,
 * offset by the cell's origin), so a record drawn in a cell is the same image-space record a 1x1 pane draws and saves.
 * The overlay draws one clipped <g> per cell, each cell's records on it; a drawing stays in the cell it started in
 * (points clamped to it) and follows its image when the grid scrolls. ROI statistics are read in 1x1 only (the probe
 * texture is the 1x1 view's).
 *
 * Coordinates
 *   2D record:  points are image pixel coordinates [column, row], continuous, (0,0) the top-left corner of the first
 *               pixel (the DICOM GSPS/SCOORD convention; a pixel's centre is +0.5).
 *   MPR record: points are patient LPS millimetres [x, y, z] on the plane `plane` ({origin, rowDir, colDir, normal,
 *               spacingMm}); the record is shown whenever the pane's MPR plane is that plane again.
 *
 * Calibration (resolveCalibration): PixelSpacing (top level or the functional groups) -> ImagerPixelSpacing (divided
 * by EstimatedRadiographicMagnificationFactor when present, otherwise flagged "detector") -> an ultrasound region
 * (SequenceOfUltrasoundRegions, physical units cm) holding every point -> uncalibrated (values in px, labelled so).
 * PixelSpacing is [row spacing, column spacing]: a step along a row (x) is PixelSpacing[1] mm, down a column (y) [0].
 * Lengths, angles and areas are computed in millimetre space, so anisotropic pixels measure correctly.
 *
 * ROI statistics come from the resident GPU texture (ViewportController._resolveGpuProbeSource +
 * GpuVolumeRenderer.readRegion): raw samples -> rescale slope/intercept -> mean, sample SD, min, max (HU for CT). On a 2D
 * image they are its own stored values (ViewportController.regionValueSource): a slice drawn from the series' volume loads its
 * own texture first, and has no numbers meanwhile.
 * A pane still on the server-rendered (JPEG/PNG) tier, a colour image, or a PDF has no raw pixels in the browser:
 * the ROI then shows its area and "No pixel statistics" and its reference carries no stats.
 *
 * Report references (toReference): length/angle/Cobb -> kind "measurement", ROIs -> kind "roi", with
 *   measurement: {type: "length"|"angle"|"ellipse"|"rect"|"freehand", valueMm | value, unit, points, stats?, gsps?}
 * exactly the reference shape that a report keeps (stats.unit statisticsOf()'s; gsps: the SOP Instance UID of
 * the GSPS the record is stored in, src/viewer/measurement-save.js, cleared when it is edited). Arrows and text are
 * annotations only.
 *
 * UMD: `DVMeasurements` in the browser (load after view-state.js), CommonJS under node (pure parts are unit tested
 * in test/measurements.test.js; the overlay class needs a DOM and a ViewportController).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    require("./suv"); // DV.pixelUnit
    module.exports = factory(require("./view-state"), root);
  } else root.DVMeasurements = factory(root.DVViewState, root);
})(typeof globalThis !== "undefined" ? globalThis : this, function (ViewState, root) {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const $ = DV.$;
  // `tr`: `t` names times and points here.
  const { t: tr, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  // ---- tools --------------------------------------------------------------------------------------------------------

  // points: how many clicks/drag ends make one (0 = freehand path). refType: the reference's measurement.type (null =
  // annotation). label: what a person reads, in the viewer's language when it is read; never saved.
  const TOOLS = Object.freeze({
    length: Object.freeze({ get label() { return tr("Length"); }, key: "M", points: 2, kind: "measurement", refType: "length" }),
    angle: Object.freeze({ get label() { return tr("Angle"); }, key: "G", points: 3, kind: "measurement", refType: "angle" }),
    cobb: Object.freeze({ get label() { return tr("Cobb angle"); }, key: "O", points: 4, kind: "measurement", refType: "angle" }),
    ellipse: Object.freeze({ get label() { return tr("Ellipse ROI"); }, key: "E", points: 2, kind: "roi", refType: "ellipse" }),
    rect: Object.freeze({ get label() { return tr("Rectangle ROI"); }, key: "X", points: 2, kind: "roi", refType: "rect" }),
    freehand: Object.freeze({ get label() { return tr("Freehand ROI"); }, key: "F", points: 0, kind: "roi", refType: "freehand" }),
    // A polygon: a click per vertex, double-click or Enter closes it, Esc drops it (points: no number closes it by itself).
    // Its reference is a freehand outline's.
    polygon: Object.freeze({ get label() { return tr("Polygon ROI"); }, key: "U", points: Infinity, kind: "roi", refType: "freehand" }),
    arrow: Object.freeze({ get label() { return tr("Arrow"); }, key: "Q", points: 2, kind: null, refType: null }),
    text: Object.freeze({ get label() { return tr("Text"); }, key: "T", points: 1, kind: null, refType: null }),
    // A count point of the pane's count class (a slide only): one click, one point.
    count: Object.freeze({ get label() { return tr("Count"); }, key: "D", points: 1, kind: null, refType: null }),
  });
  const TOOL_NAMES = Object.freeze(Object.keys(TOOLS));
  // Lower-case key -> tool (viewport-grid.js's shortcut handler).
  const TOOL_KEYS = Object.freeze(TOOL_NAMES.reduce((out, name) => ({ ...out, [TOOLS[name].key.toLowerCase()]: name }), {}));
  const ROI_TYPES = Object.freeze(["ellipse", "rect", "freehand", "polygon"]);
  const isRoi = (type) => ROI_TYPES.includes(type);
  // A region whose outline is its points (not the box of two of them).
  const isPath = (type) => type === "freehand" || type === "polygon";

  // ---- count classes ------------------------------------------------------------------------------------------------

  // Four classes, each with its own colour. A class's name is the one the user gave it (in the records of its points, text),
  // else "Class n" in the viewer's language; what is saved of a default name is "" (an SR names it "Class n").
  const COUNT_CLASSES = 4;
  const COUNT_COLORS = Object.freeze(["#ff6b6b", "#4fc3f7", "#aed581", "#ffd54f"]);
  const classNames = new Array(COUNT_CLASSES).fill(""); // renamed in this page, before a point of it carried the name
  const classOf = (record) => (Number.isInteger(record && record.cls) && record.cls >= 0 && record.cls < COUNT_CLASSES ? record.cls : 0);
  /** The own name of class `cls` (records: count records that may carry it), "" when it has the default one. */
  function countClassText(cls, records) {
    const named = (records || []).find((r) => r && r.type === "count" && classOf(r) === cls && String(r.text || "").trim());
    return named ? String(named.text).trim() : classNames[cls] || "";
  }
  /** The name of class `cls` as it is shown. */
  const countClassName = (cls, records) => countClassText(cls, records) || tr("Class {n}", { n: cls + 1 });
  /** Of `points` (count records), how many of each class are inside region `region`: [n per class]. */
  function countsIn(region, points) {
    const out = new Array(COUNT_CLASSES).fill(0);
    if (!region || !isRoi(region.type) || !Array.isArray(region.points)) return out;
    const need = isPath(region.type) ? 3 : 2;
    if (region.points.length < need) return out;
    const inside = roiContains(region.type, region.points);
    for (const p of points || []) {
      if (!p || p.type !== "count" || !p.points || !p.points[0]) continue;
      if (inside(p.points[0][0], p.points[0][1])) out[classOf(p)] += 1;
    }
    return out;
  }
  /**
   * The lines a region on a slide adds for the count points inside it: "Class 1: 12 (340/mm²)" per class that has any (the
   * density only with a spacing). `points`: the slide's count records.
   */
  function countLines(region, points) {
    const counts = countsIn(region, points);
    if (!counts.some((n) => n > 0)) return [];
    const values = computeValues(region);
    const mm2 = values && values.calibrated ? (values.unit === "um2" ? values.value / 1e6 : values.unit === "mm2" ? values.value : null) : null;
    const lines = [];
    counts.forEach((n, cls) => {
      if (!n) return;
      const name = countClassName(cls, points);
      if (!(mm2 > 0)) {
        lines.push(tr("{name}: {n}", { name, n }));
        return;
      }
      const d = n / mm2;
      lines.push(tr("{name}: {n} ({density}/mm²)", { name, n, density: d < 10 ? d.toFixed(1) : `${Math.round(d)}` }));
    });
    return lines;
  }
  const isMeasurable = (type) => !!(TOOLS[type] && TOOLS[type].refType);

  // One palette for the SVG overlay and the snapshot canvas, so a report picture looks like the pane.
  // A record of an extension's (record.extension) may have a label { name, color, dashed, values }: its colour is the shape's.
  const STYLE = Object.freeze({
    stroke: "#ffb347",
    selected: "#ffe066",
    halo: "rgba(0, 0, 0, 0.8)",
    fill: "rgba(255, 179, 71, 0.10)",
    text: "#ffe2b8",
    lineWidth: 2,
    haloWidth: 4,
    fontSize: 12,
    lineHeight: 15,
    font: "12px -apple-system, 'Segoe UI', Roboto, Arial, sans-serif",
    handleRadius: 4,
    dotRadius: 4,
  });
  const DASHES = [7, 5]; // of a label that is `dashed`
  const FREEHAND_MAX_POINTS = 500;
  const MIN_DRAG_PX = 4; // screen pixels a press must move to count as a drag (else it is a click)
  const FINGER_HIT = Object.freeze({ handleRadius: 22, tolerance: 14 }); // a press of a finger (byFinger): a larger target

  // ---- small value helpers ------------------------------------------------------------------------------------------

  function numbers(raw) {
    if (raw == null) return [];
    if (Array.isArray(raw)) return raw.reduce((out, v) => out.concat(numbers(v)), []);
    if (typeof raw === "number") return Number.isFinite(raw) ? [raw] : [];
    if (typeof raw === "object") return [];
    return String(raw)
      .split("\\")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .map(Number)
      .filter((n) => Number.isFinite(n));
  }
  function firstNumber(raw) {
    const n = numbers(raw);
    return n.length ? n[0] : null;
  }
  function items(raw) {
    if (Array.isArray(raw)) return raw.filter((o) => o && typeof o === "object" && !Array.isArray(o));
    if (raw && typeof raw === "object") return [raw];
    return [];
  }
  function round(v, digits) {
    const f = Math.pow(10, digits);
    const r = Math.round(v * f) / f;
    return r === 0 ? 0 : r;
  }

  // ---- calibration --------------------------------------------------------------------------------------------------

  const UNCALIBRATED = Object.freeze({ calibrated: false, colMm: 1, rowMm: 1, source: "none" });
  const MPR_CALIBRATION = Object.freeze({ calibrated: true, colMm: 1, rowMm: 1, source: "MPR" });

  function spacingPair(raw) {
    const v = numbers(raw);
    return v.length >= 2 && v[0] > 0 && v[1] > 0 ? [v[0], v[1]] : null;
  }

  const isSameSpacing = (a, b) => [0, 1].every((i) => Math.abs(a[i] - b[i]) <= 1e-6 * a[i]);
  const hasText = (raw) => String(Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "")).trim() !== "";

  // Enhanced multi-frame objects carry PixelSpacing in PixelMeasuresSequence (per frame, else shared).
  function functionalGroupSpacing(md, frameIndex) {
    const perFrame = items(md.PerFrameFunctionalGroupsSequence)[Math.max(0, frameIndex || 0)];
    const shared = items(md.SharedFunctionalGroupsSequence)[0];
    for (const group of [perFrame, shared]) {
      const measures = group && items(group.PixelMeasuresSequence)[0];
      const spacing = measures && spacingPair(measures.PixelSpacing);
      if (spacing) return spacing;
    }
    return null;
  }

  // The first ultrasound region in centimetres (PhysicalUnits 3) holding every point; region bounds are inclusive pixel
  // indices, so a point may sit up to the far edge of the last pixel.
  function ultrasoundRegionCalibration(md, points) {
    if (!Array.isArray(points) || !points.length) return null;
    for (const region of items(md.SequenceOfUltrasoundRegions)) {
      if (firstNumber(region.PhysicalUnitsXDirection) !== 3 || firstNumber(region.PhysicalUnitsYDirection) !== 3) continue;
      const dx = Math.abs(firstNumber(region.PhysicalDeltaX));
      const dy = Math.abs(firstNumber(region.PhysicalDeltaY));
      if (!(dx > 0) || !(dy > 0)) continue;
      const x0 = firstNumber(region.RegionLocationMinX0);
      const y0 = firstNumber(region.RegionLocationMinY0);
      const x1 = firstNumber(region.RegionLocationMaxX1);
      const y1 = firstNumber(region.RegionLocationMaxY1);
      if ([x0, y0, x1, y1].some((v) => v == null)) continue;
      if (points.every(([x, y]) => x >= x0 && x <= x1 + 1 && y >= y0 && y <= y1 + 1)) {
        return { calibrated: true, colMm: dx * 10, rowMm: dy * 10, source: "ultrasound region" };
      }
    }
    return null;
  }

  /**
   * metadata: the instance's DICOM JSON (keyword keys); frameIndex: 0-based; points: the record's image points (only
   * the ultrasound-region rule looks at them). -> {calibrated, colMm, rowMm, source, detector?}
   */
  function resolveCalibration(metadata, { frameIndex = 0, points = null } = {}) {
    const md = metadata && typeof metadata === "object" ? metadata : {};
    const ips = spacingPair(md.ImagerPixelSpacing);
    const own = spacingPair(md.PixelSpacing);
    const ps = own || functionalGroupSpacing(md, frameIndex);
    if (ps) {
      // A projection image whose Pixel Spacing is the imager's and which names no calibration was never corrected to the
      // patient (PS3.3 10.7.1.3).
      const atDetector = own && ips && !hasText(md.PixelSpacingCalibrationType) && isSameSpacing(own, ips);
      return { calibrated: true, rowMm: ps[0], colMm: ps[1], source: "PixelSpacing", ...(atDetector ? { detector: true } : {}) };
    }
    if (ips) {
      const magnification = firstNumber(md.EstimatedRadiographicMagnificationFactor);
      if (magnification > 0) {
        return { calibrated: true, rowMm: ips[0] / magnification, colMm: ips[1] / magnification, source: "ImagerPixelSpacing/magnification" };
      }
      // At the detector plane: true anatomy is smaller by the (unknown) geometric magnification. Said on the label.
      return { calibrated: true, rowMm: ips[0], colMm: ips[1], source: "ImagerPixelSpacing", detector: true };
    }
    return ultrasoundRegionCalibration(md, points) || { ...UNCALIBRATED };
  }

  /** Whether lengths by the one are lengths by the other. */
  function isSameCalibration(a, b) {
    const [was, now] = [a || UNCALIBRATED, b || UNCALIBRATED];
    const isNear = (x, y) => Math.abs(x - y) <= 1e-6 * Math.max(Math.abs(x), Math.abs(y));
    return !!was.calibrated === !!now.calibrated && isNear(was.colMm, now.colMm) && isNear(was.rowMm, now.rowMm);
  }

  // ---- vectors (MPR) ------------------------------------------------------------------------------------------------

  const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  function unit3(a) {
    const n = Math.hypot(a[0], a[1], a[2]);
    return n < 1e-12 ? a.slice() : [a[0] / n, a[1] / n, a[2] / n];
  }

  // Patient points -> [u, v] millimetres in a plane ({origin, rowDir, colDir}).
  function planeCoords(points, plane) {
    const row = unit3(plane.rowDir);
    const col = unit3(plane.colDir);
    return points.map((p) => {
      const d = sub3(p, plane.origin);
      return [dot3(d, row), dot3(d, col)];
    });
  }

  // Is `plane` (a record's) the plane `basis` (plgResolvePaneBasis, mode "mpr") shows? Parallel within ~0.8 degrees and
  // within half a step (or 0.5 mm) along the normal.
  function isSamePlane(plane, basis) {
    if (!plane || !basis || !plane.origin || !basis.origin) return false;
    const n1 = unit3(plane.normal || cross3(plane.rowDir, plane.colDir));
    const n2 = unit3(basis.normal || cross3(basis.rowDir, basis.colDir));
    if (Math.abs(dot3(n1, n2)) < 0.9999) return false;
    const step = Math.max(0.5, 0.5 * (Number(basis.mmPerPxCol) || 0));
    return Math.abs(dot3(sub3(plane.origin, basis.origin), n2)) <= step;
  }

  // ---- geometry -----------------------------------------------------------------------------------------------------

  // A record's points in its measurement plane plus the calibration that turns them into millimetres.
  function measurePoints(record) {
    if (record.space === "patient" && record.plane) return { pts: planeCoords(record.points || [], record.plane), cal: MPR_CALIBRATION };
    return { pts: record.points || [], cal: record.cal || UNCALIBRATED };
  }

  function distance(a, b, cal = UNCALIBRATED) {
    return Math.hypot((b[0] - a[0]) * cal.colMm, (b[1] - a[1]) * cal.rowMm);
  }

  // Angle at vertex v between v->a and v->b, degrees in [0, 180], measured in millimetre space.
  function angleAt(a, v, b, cal = UNCALIBRATED) {
    const u = [(a[0] - v[0]) * cal.colMm, (a[1] - v[1]) * cal.rowMm];
    const w = [(b[0] - v[0]) * cal.colMm, (b[1] - v[1]) * cal.rowMm];
    const nu = Math.hypot(u[0], u[1]);
    const nw = Math.hypot(w[0], w[1]);
    if (nu < 1e-12 || nw < 1e-12) return null;
    const c = Math.max(-1, Math.min(1, (u[0] * w[0] + u[1] * w[1]) / (nu * nw)));
    return (Math.acos(c) * 180) / Math.PI;
  }

  // Cobb angle: the acute angle between line p0-p1 and line p2-p3 (degrees in [0, 90]), in millimetre space.
  function cobbAngle(p0, p1, p2, p3, cal = UNCALIBRATED) {
    const d1 = [(p1[0] - p0[0]) * cal.colMm, (p1[1] - p0[1]) * cal.rowMm];
    const d2 = [(p3[0] - p2[0]) * cal.colMm, (p3[1] - p2[1]) * cal.rowMm];
    const n1 = Math.hypot(d1[0], d1[1]);
    const n2 = Math.hypot(d2[0], d2[1]);
    if (n1 < 1e-12 || n2 < 1e-12) return null;
    const c = Math.min(1, Math.abs(d1[0] * d2[0] + d1[1] * d2[1]) / (n1 * n2));
    return (Math.acos(c) * 180) / Math.PI;
  }

  function polygonArea(pts) {
    let twice = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      twice += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(twice) / 2;
  }

  function bounds(pts) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    return { minX, minY, maxX, maxY };
  }

  // Axis-aligned (in the record's own plane) ellipse inscribed in the box p0-p1, as a closed polygon.
  function ellipsePolygon(p0, p1, segments = 72) {
    const cx = (p0[0] + p1[0]) / 2;
    const cy = (p0[1] + p1[1]) / 2;
    const rx = Math.abs(p1[0] - p0[0]) / 2;
    const ry = Math.abs(p1[1] - p0[1]) / 2;
    const out = [];
    for (let i = 0; i < segments; i++) {
      const t = (2 * Math.PI * i) / segments;
      out.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
    }
    return out;
  }

  const rectCorners = (p0, p1) => {
    const b = bounds([p0, p1]);
    return [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]];
  };

  /**
   * -> {value, unit, calibrated, detector, cal} | null when the record has too few points.
   *   length: mm (or px), angle/cobb: deg, ROI: mm2 (or px2).
   */
  function computeValues(record) {
    if (!record || !TOOLS[record.type]) return null;
    const { pts, cal } = measurePoints(record);
    const calibrated = !!cal.calibrated;
    const base = { calibrated, detector: !!cal.detector, cal };
    // A slide's lengths and areas are shown in µm (a calibrated slide), from base-level pixels and the base spacing.
    const slide = record.space === "slide" && calibrated;
    const lengthUnit = slide ? "um" : calibrated ? "mm" : "px";
    const areaUnit = slide ? "um2" : calibrated ? "mm2" : "px2";
    const lengthScale = slide ? 1000 : 1;
    const areaScale = slide ? 1e6 : 1;
    switch (record.type) {
      case "length":
        if (pts.length < 2) return null;
        return { ...base, value: distance(pts[0], pts[1], cal) * lengthScale, unit: lengthUnit };
      case "angle": {
        const deg = pts.length >= 3 ? angleAt(pts[0], pts[1], pts[2], cal) : null;
        return deg == null ? null : { ...base, value: deg, unit: "deg" };
      }
      case "cobb": {
        const deg = pts.length >= 4 ? cobbAngle(pts[0], pts[1], pts[2], pts[3], cal) : null;
        return deg == null ? null : { ...base, value: deg, unit: "deg" };
      }
      case "rect":
      case "ellipse": {
        if (pts.length < 2) return null;
        const w = Math.abs(pts[1][0] - pts[0][0]) * cal.colMm;
        const h = Math.abs(pts[1][1] - pts[0][1]) * cal.rowMm;
        const area = record.type === "rect" ? w * h : (Math.PI * w * h) / 4;
        return { ...base, value: area * areaScale, unit: areaUnit };
      }
      case "freehand":
      case "polygon":
        if (pts.length < 3) return null;
        return { ...base, value: polygonArea(pts) * cal.colMm * cal.rowMm * areaScale, unit: areaUnit };
      default:
        return null;
    }
  }

  // ---- formatting ---------------------------------------------------------------------------------------------------

  // Rounded, and in the unit that is drawn: [digits, unit].
  function roundedLength(v, unit) {
    if (unit === "um") return Math.round(v) < 1000 ? [v < 10 ? v.toFixed(1) : `${Math.round(v)}`, "um"] : [(v / 1000).toFixed(2), "mm"];
    if (unit === "px") return [v.toFixed(1), "px"];
    return v < 10 ? [v.toFixed(1), "mm"] : [(v / 10).toFixed(1), "cm"];
  }
  function roundedArea(v, unit) {
    if (unit === "um2") return Math.round(v) < 1e6 ? [`${Math.round(v)}`, "um2"] : [(v / 1e6).toFixed(2), "mm2"];
    if (unit === "px2") return [`${Math.round(v)}`, "px2"];
    return v < 100 ? [v.toFixed(1), "mm2"] : [(v / 100).toFixed(2), "cm2"];
  }
  const DRAWN_UNITS = { um: " µm", mm: " mm", cm: " cm", px: " px", um2: " µm²", mm2: " mm²", cm2: " cm²", px2: " px²", deg: "°" };
  function formatStat(v, digits = 1) {
    if (!Number.isFinite(v)) return "";
    return Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(digits);
  }
  // computeValues' value as it is drawn: {text, value, unit}, "3.2 cm", 3.2, "cm".
  function shownValue({ value, unit }) {
    const rounded = unit === "deg" ? [value.toFixed(1), unit] : /2$/.test(unit) ? roundedArea(value, unit) : roundedLength(value, unit);
    return { text: rounded[0] + DRAWN_UNITS[rounded[1]], value: Number(rounded[0]), unit: rounded[1] };
  }
  const formatLength = (value, unit) => shownValue({ value, unit }).text;
  const formatArea = formatLength;
  const formatAngle = (value) => formatLength(value, "deg");
  const formatValue = (values) => (values ? shownValue(values).text : "");
  // statisticsOf's numbers as they are drawn, as texts, with the unit's ("" when it isn't known).
  const shownStatistics = ({ mean, sd, min, max, digits, unit }) => {
    const [a, b, c, d] = [mean, sd, min, max].map((v) => formatStat(v, digits));
    return { mean: a, sd: b, min: c, max: d, unit };
  };
  function qualifier(values) {
    if (!values || values.unit === "deg") return "";
    if (!values.calibrated) return " (uncalibrated)";
    return values.detector ? " (detector)" : "";
  }

  // Whether the lengths of `record` are known to be those on the detector: by the header that its image has now, as a record that
  // was saved may not say it. `header` is of another spacing than the record, or isn't here: what the record says.
  function isAtDetector(record, header = headerOf(record)) {
    const cal = record.cal || UNCALIBRATED;
    if (!header || record.space === "patient" || record.space === "slide") return !!cal.detector;
    const now = resolveCalibration(header, { frameIndex: record.frameIndex || 0, points: record.points });
    return !!(isSameCalibration(cal, now) ? now : cal).detector;
  }

  // The header that the study has now of the image that `record` is on; of a plane, of the first image of its series.
  function headerOf(record) {
    const entry = DV.studyStore && record.studyUid ? DV.studyStore.getEntry(record.studyUid) : null;
    if (!entry || typeof DV.findInstanceMetadataInStudy !== "function") return null;
    const of = (sop) => DV.findInstanceMetadataInStudy(entry.metadata, record.seriesUid, sop);
    if (record.space !== "patient") return of(record.sopUid);
    for (const series of entry.seriesList || []) {
      if (series.seriesInstanceUID !== record.seriesUid) continue;
      for (const { sopInstanceUID } of series.instances || []) {
        const header = of(sopInstanceUID);
        if (header) return header;
      }
    }
    return null;
  }

  /**
   * The statistics of a region as everybody gets them: the label, the lists, an extension, a report, a saved object.
   * -> {mean, sd, min, max, n, unit, ucum, digits?, approximate?, clipped?} in the unit that the hover readout has for
   * the same image (suv.js pixelUnit: SUVbw, HU, Bq/ml, ...), or null when there are none.
   * record.stats has the image's own values: what they are is asked of `header` here, when they are read, so that a
   * corrected patient weight or modality counts at once, and for all of them.
   */
  function statisticsOf(record, header = headerOf(record)) {
    const s = record && !record.allFrames && record.stats;
    if (!s || !Number.isFinite(s.mean)) return null;
    const { factor, unit, ucum, digits } = DV.pixelUnit(header, record.modality);
    return {
      mean: s.mean * factor, sd: s.sd * factor, min: s.min * factor, max: s.max * factor, n: s.n, unit, ucum,
      ...(digits ? { digits } : {}),
      ...(s.approximate ? { approximate: true } : {}),
      ...(s.clipped ? { clipped: true } : {}),
    };
  }

  /**
   * What the overlay, the list and the reference label show.
   * -> {short, shown, lines[], aria}
   * header: the image's, if the caller has it (statisticsOf).
   *   short: one line ("3.2 cm", "Cobb 23.4°", "1.20 cm², mean 42.1 HU"), always in English: what is saved (a GSPS or SR
   *   label), given to an extension and written in a report; shown: the same in the viewer's language, for a list;
   *   lines: the on-image label; aria: spoken text. lines and aria are in the viewer's language.
   */
  function describe(record, header = undefined) {
    const said = describeOwn(record, header);
    const { label } = record;
    if (!label) return said;
    // An extension's label (record.label) comes first, or stands alone. `short` stays the value: it is no text of the viewer's.
    const lines = [label.name, ...(label.values === false ? [] : said.lines)];
    return { ...said, shown: [label.name, ...(label.values === false ? [] : [said.shown])].filter(Boolean).join(": "), lines, aria: `${label.name}, ${said.aria}` };
  }

  function describeOwn(record, header) {
    const name = TOOLS[record.type] ? TOOLS[record.type].label : tr("Measurement");
    if (record.type === "text") {
      const text = String(record.text || "");
      return { short: text, shown: text, lines: text ? [text] : [], aria: tr("Text annotation: {text}", { text }) };
    }
    if (record.type === "count") {
      // A dot of its class's colour: no label on the slide; the list and the HUD's count line name the class.
      const name = countClassName(classOf(record), [record]);
      return { short: name, shown: name, lines: [], aria: tr("Count point: {name}", { name }) };
    }
    if (record.type === "arrow") {
      return {
        short: record.text ? `Arrow: ${record.text}` : "Arrow",
        shown: record.text ? tr("Arrow: {text}", { text: record.text }) : tr("Arrow"),
        lines: record.text ? [record.text] : [],
        aria: tr("Arrow annotation"),
      };
    }
    const values = computeValues(record);
    if (!values) return { short: "", shown: "", lines: [], aria: name };
    const image = header || headerOf(record);
    values.detector = values.unit !== "deg" && isAtDetector(record, image);
    const value = formatValue(values);
    const main = `${record.type === "cobb" ? "Cobb " : ""}${value}${qualifier(values)}`;
    const qualified = !qualifier(values) ? value
      : values.calibrated ? tr("{value} (detector)", { value }) : tr("{value} (uncalibrated)", { value });
    const mainShown = record.type === "cobb" ? tr("Cobb {value}", { value: qualified }) : qualified;
    if (!isRoi(record.type)) return { short: main, shown: mainShown, lines: [mainShown], aria: `${name} ${mainShown}` };
    const lines = [mainShown];
    let short = main;
    let shown = mainShown;
    const s = statisticsOf(record, image);
    if (record.allFrames) {
      // Its pixel values are other ones on each frame: the size only.
    } else if (s) {
      const stats = shownStatistics(s);
      const unit = stats.unit ? ` ${stats.unit}` : "";
      lines.push(`${s.approximate ? "≈" : ""}${tr("Mean {mean}{unit}  SD {sd}", { mean: stats.mean, unit, sd: stats.sd })}`);
      lines.push(tr("Min {min}  Max {max}", { min: stats.min, max: stats.max }));
      short = `${main}, mean ${stats.mean}${unit}`;
      shown = tr("{value}, mean {mean}{unit}", { value: mainShown, mean: stats.mean, unit });
    } else if (record.statsState === "unavailable") {
      lines.push(tr("No pixel statistics"));
    } else if (record.statsState === "tiles") {
      // Tile mode reads no pixels (the probe texture is the 1x1 view's): shown on the label only, never stored.
      lines.push(tr("Statistics in 1×1"));
    }
    return { short, shown, lines, aria: `${name} ${lines.join(", ")}` };
  }

  // ---- statistics ---------------------------------------------------------------------------------------------------

  // mean, sample standard deviation (n - 1), min, max, n. null for no samples.
  function computeStats(values) {
    const n = values ? values.length : 0;
    if (!n) return null;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = values[i];
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const mean = sum / n;
    let ss = 0;
    for (let i = 0; i < n; i++) ss += (values[i] - mean) * (values[i] - mean);
    return { mean, sd: n > 1 ? Math.sqrt(ss / (n - 1)) : 0, min, max, n };
  }

  // Point-in-ROI test in the ROI's own 2D space: rect/ellipse from the box p0-p1, freehand an even-odd polygon.
  function roiContains(type, pts) {
    if (type === "rect") {
      const b = bounds(pts.slice(0, 2));
      return (x, y) => x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;
    }
    if (type === "ellipse") {
      const cx = (pts[0][0] + pts[1][0]) / 2;
      const cy = (pts[0][1] + pts[1][1]) / 2;
      const rx = Math.abs(pts[1][0] - pts[0][0]) / 2;
      const ry = Math.abs(pts[1][1] - pts[0][1]) / 2;
      if (rx <= 0 || ry <= 0) return () => false;
      return (x, y) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
    }
    if (isPath(type)) return (x, y) => pointInPolygon(x, y, pts);
    return () => false;
  }

  function pointInPolygon(x, y, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0];
      const yi = poly[i][1];
      const xj = poly[j][0];
      const yj = poly[j][1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // Whether a region with the bounds `b` has the place of a pixel beyond the image's edge, which has no value.
  const leaves = (b, width, height) => b.minX < -0.5 || b.minY < -0.5 || b.maxX > width + 0.5 || b.maxY > height + 0.5;

  /**
   * Raw samples of the texels whose centres fall inside a 2D ROI. The texture may be smaller than the image (a coarse
   * progressive pass): texel (tx, ty)'s centre is image point ((tx + .5) * imageWidth / texWidth, ...).
   *   read(x, y, width, height) -> Uint16Array|number[] row-major (row y first), or null
   * -> number[] of raw samples (possibly empty), or null when the read failed.
   */
  function sampleImageRoi(type, pts, { imageWidth, imageHeight, texWidth, texHeight, read }) {
    if (!(imageWidth > 0) || !(imageHeight > 0) || !(texWidth > 0) || !(texHeight > 0) || typeof read !== "function") return null;
    const sx = texWidth / imageWidth;
    const sy = texHeight / imageHeight;
    const b = bounds(isPath(type) ? pts : pts.slice(0, 2));
    const x0 = Math.max(0, Math.floor(b.minX * sx));
    const y0 = Math.max(0, Math.floor(b.minY * sy));
    const x1 = Math.min(texWidth, Math.ceil(b.maxX * sx));
    const y1 = Math.min(texHeight, Math.ceil(b.maxY * sy));
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return [];
    const region = read(x0, y0, w, h);
    if (!region) return null;
    const contains = roiContains(type, pts);
    const out = [];
    for (let ty = 0; ty < h; ty++) {
      const iy = (y0 + ty + 0.5) / sy;
      for (let tx = 0; tx < w; tx++) {
        if (contains((x0 + tx + 0.5) / sx, iy)) out.push(region[ty * w + tx]);
      }
    }
    return out;
  }

  // ---- the reference shape that a report keeps ----------------------------------------------------------------------

  function roundedPoints(pts, digits = 2) {
    return pts.map((p) => [round(p[0], digits), round(p[1], digits)]);
  }

  // The record's points as the reference carries them: image pixels (2D) or [u, v] mm in view.mpr's plane (MPR).
  // Rect -> 4 corners (clockwise from top-left), ellipse -> 4 axis end points (the longer axis in mm first, as DICOM's
  // ELLIPSE graphic type wants), length 2, angle 3 (arm end, vertex, arm end), Cobb 4 (line 1, line 2), freehand the
  // polygon (not closed: the first point is not repeated).
  // outlinePoints: of `pts` in the record's plane, not rounded. referencePoints: of the record, rounded.
  function outlinePoints(type, pts, cal = UNCALIBRATED) {
    if (type === "rect") return rectCorners(pts[0], pts[1]);
    if (type !== "ellipse") return pts;
    const b = bounds(pts.slice(0, 2));
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    const horizontal = [[b.minX, cy], [b.maxX, cy]];
    const vertical = [[cx, b.minY], [cx, b.maxY]];
    const hMm = (b.maxX - b.minX) * cal.colMm;
    const vMm = (b.maxY - b.minY) * cal.rowMm;
    return hMm >= vMm ? horizontal.concat(vertical) : vertical.concat(horizontal);
  }

  function referencePoints(record) {
    let pts;
    let cal = record.cal || UNCALIBRATED;
    if (record.space === "patient" && record.plane) {
      const mpr = record.view && record.view.mpr;
      const plane = mpr && Array.isArray(mpr.basis) && mpr.origin ? { origin: mpr.origin, rowDir: mpr.basis[0], colDir: mpr.basis[1] } : record.plane;
      pts = planeCoords(record.points, plane);
      cal = MPR_CALIBRATION;
    } else {
      pts = record.points;
    }
    pts = outlinePoints(record.type, pts, cal);
    return roundedPoints(pts.slice(0, 1000));
  }

  /**
   * The reference that a report keeps for a measurement/ROI record, or null for an arrow/text or an incomplete shape.
   *   id: reference id (default the record id), label: default describe().short, view: default the record's view.
   */
  function toReference(record, { id, label, view } = {}) {
    if (!record || !isMeasurable(record.type)) return null;
    const values = computeValues(record);
    if (!values) return null;
    const tool = TOOLS[record.type];
    const measurement = { type: tool.refType };
    if (values.unit === "mm") measurement.valueMm = round(values.value, 2);
    else measurement.value = round(values.value, values.unit === "deg" ? 1 : 2);
    measurement.unit = values.unit;
    measurement.points = referencePoints(record);
    const s = isRoi(record.type) ? statisticsOf(record) : null;
    if (s) {
      measurement.stats = { mean: round(s.mean, 2), sd: round(s.sd, 2), min: round(s.min, 2), max: round(s.max, 2) };
      if (values.unit === "mm2") measurement.stats.areaMm2 = round(values.value, 2);
      measurement.stats.unit = s.unit; // "" too: one without it is read as HU on a CT (sr.js statsUnit)
    }
    // The GSPS this measurement is stored in (measurement-save.js), until it is edited again.
    if (typeof record.gsps === "string" && record.gsps) measurement.gsps = record.gsps;
    const ref = ViewState.buildReference({
      kind: tool.kind,
      id: id || record.id,
      label: label || describe(record).short,
      studyUid: record.studyUid,
      seriesUid: record.seriesUid,
      sopUid: record.space === "patient" ? undefined : record.sopUid,
      sopClass: record.sopClass,
      frameIndex: record.allFrames ? undefined : record.frameIndex,
      frameCount: record.frameCount,
      seriesNumber: record.seriesNumber,
      instanceNumber: record.space === "patient" ? undefined : record.instanceNumber,
      view: view !== undefined ? view : record.view || undefined,
    });
    ref.measurement = measurement;
    return ref;
  }

  // ---- in-memory store ----------------------------------------------------------------------------------------------

  // A slide record's Tracking Unique Identifier (the slide SR's, src/core/objects/slide-sr.js): 2.25. and a random 128-bit
  // number, minted once with the record and kept with it through every version, draft and save.
  function newTrackingUid() {
    const b = new Uint8Array(16);
    globalThis.crypto.getRandomValues(b);
    let n = 0n;
    for (const x of b) n = (n << 8n) | BigInt(x);
    return `2.25.${n.toString()}`;
  }

  // Several frames, one behind the other.
  const ALL_FRAMES_ICON = "<svg viewBox='0 0 16 16' width='14' height='14' aria-hidden='true' focusable='false' fill='none' stroke='currentColor' stroke-width='1.5' stroke-linejoin='round'><rect x='1.5' y='6' width='8.5' height='8'/><path d='M4 6V3.8h8.5v8H10M6.5 3.8V1.5H15v8h-2.5'/></svg>";

  let idCounter = 0;
  function newMeasurementId() {
    idCounter = (idCounter + 1) % 1679616;
    return `m${Date.now().toString(36)}${idCounter.toString(36)}`;
  }

  // How many of `records` are versions of the same measurement as `record` (record.versionOf), itself too.
  const versionCount = (record, records) => {
    const of = (r) => r.versionOf || r.id;
    return record.versionOf || records.some((r) => r.versionOf === record.id)
      ? records.filter((r) => of(r) === of(record)).length
      : 1;
  };
  /** "one of 2 versions" for a record of which `records` have another version (record.versionOf), else "". Shown only. */
  function versionNote(record, records) {
    const n = versionCount(record, records);
    return n > 1 ? tr("one of {n} versions", { n }) : "";
  }

  // Records for every study open in this viewer, in creation order. Listeners get (event, record):
  // "add" | "update" | "remove"; onAny's are told, with nothing, of the silent changes too. The working set
  // (measurement-save.js and its save hook) keeps this user's; other users' come back from the study's stored GSPS,
  // read-only.
  // The points on an image as they are saved, to three decimals: what is measured here is what is measured of the saved one.
  const storedPoints = (record, points) =>
    record.space !== "patient" && record.space !== "slide" && Array.isArray(points)
      ? { points: points.map((p) => Array.from(p, (v) => Math.round(v * 1000) / 1000)) }
      : {};

  // record.allFrames: a mark of the whole clip, on every frame of its image. Its frameIndex is only the one it was drawn at.
  const isOnFrame = (record, frameIndex) => !!record.allFrames || (record.frameIndex || 0) === (frameIndex || 0);
  // What can be one: an arrow, a text or a region. A length or an angle is of the frame that it was made on.
  const canBeOnAllFrames = (type) => type === "arrow" || type === "text" || isRoi(type);

  class MeasurementStore {
    constructor() {
      this.records = new Map();
      this.listeners = new Set();
      this.watchers = new Set();
    }

    onAny(fn) {
      this.watchers.add(fn);
      return () => this.watchers.delete(fn);
    }

    _changed() {
      for (const fn of [...this.watchers]) fn();
    }

    _emit(event, record) {
      for (const fn of Array.from(this.listeners)) {
        try {
          fn(event, record);
        } catch (err) {
          console.error(err);
        }
      }
    }

    on(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }

    add(record) {
      if (!record || !TOOLS[record.type]) throw new Error("unknown measurement type");
      const r = { ...record, ...storedPoints(record, record.points), id: record.id || newMeasurementId(), createdAt: record.createdAt || Date.now() };
      this.records.set(r.id, r);
      this._changed();
      this._emit("add", r);
      return r;
    }

    get(id) {
      return this.records.get(id) || null;
    }

    // Merges `patch`; `silent` skips listeners (derived values such as stats, written while painting).
    update(id, patch, { silent = false } = {}) {
      const r = this.records.get(id);
      if (!r) return null;
      Object.assign(r, patch, storedPoints({ ...r, ...patch }, patch && patch.points));
      this._changed();
      if (!silent) this._emit("update", r);
      return r;
    }

    // `silent`: the working set replacing its list, not the user deleting something.
    remove(id, { silent = false } = {}) {
      const r = this.records.get(id);
      if (!r) return false;
      this.records.delete(id);
      this._changed();
      if (!silent) this._emit("remove", r);
      return true;
    }

    list({ studyUid } = {}) {
      return Array.from(this.records.values()).filter((r) => !studyUid || r.studyUid === studyUid);
    }

    forImage(studyUid, sopUid, frameIndex) {
      return this.list({ studyUid }).filter((r) => r.space !== "patient" && r.sopUid === sopUid && isOnFrame(r, frameIndex));
    }

    forMpr(studyUid, seriesUid) {
      return this.list({ studyUid }).filter((r) => r.space === "patient" && r.seriesUid === seriesUid);
    }
  }

  // ---- projection: image space <-> pane CSS pixels -----------------------------------------------------------------

  /**
   * The pane's image transform, as applyViewerImageState sets it on .viewer-image (object-fit: contain, then
   * `translate(pan) scale(zoom) rotate(rotation) scale(flipX, flipY)` about the pane's centre).
   * -> {toScreen([x, y]) -> [sx, sy], toImage([sx, sy]) -> [x, y], scale}   (sx, sy relative to the pane's top-left)
   */
  function makeProjection({ areaWidth, areaHeight, imageWidth, imageHeight, zoom = 1, panX = 0, panY = 0, rotation = 0, flipH = false, flipV = false }) {
    const fit = Math.min(areaWidth / imageWidth, areaHeight / imageHeight);
    const cx = areaWidth / 2;
    const cy = areaHeight / 2;
    const rad = (Number(rotation) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const fx = flipH ? -1 : 1;
    const fy = flipV ? -1 : 1;
    const z = zoom > 0 ? zoom : 1;
    return {
      scale: fit * z,
      toScreen(p) {
        const lx = (p[0] - imageWidth / 2) * fit * fx;
        const ly = (p[1] - imageHeight / 2) * fit * fy;
        return [cx + panX + z * (lx * cos - ly * sin), cy + panY + z * (lx * sin + ly * cos)];
      },
      toImage(s) {
        const rx = (s[0] - cx - panX) / z;
        const ry = (s[1] - cy - panY) / z;
        const lx = rx * cos + ry * sin;
        const ly = -rx * sin + ry * cos;
        return [(lx * fx) / fit + imageWidth / 2, (ly * fy) / fit + imageHeight / 2];
      },
    };
  }

  // ---- shapes, handles, editing -------------------------------------------------------------------------------------

  // Image-space polylines a record draws: [{pts, closed, fill}].
  function shapePolylines(type, pts) {
    switch (type) {
      case "length":
      case "arrow":
        return pts.length >= 2 ? [{ pts: pts.slice(0, 2) }] : [];
      case "angle":
        return pts.length >= 2 ? [{ pts: pts.slice(0, 3) }] : [];
      case "cobb": {
        const out = [];
        if (pts.length >= 2) out.push({ pts: pts.slice(0, 2) });
        if (pts.length >= 4) out.push({ pts: pts.slice(2, 4) });
        return out;
      }
      case "rect":
        return pts.length >= 2 ? [{ pts: rectCorners(pts[0], pts[1]), closed: true, fill: true }] : [];
      case "ellipse":
        return pts.length >= 2 ? [{ pts: ellipsePolygon(pts[0], pts[1]), closed: true, fill: true }] : [];
      case "freehand":
        return pts.length >= 2 ? [{ pts, closed: true, fill: true }] : [];
      case "polygon":
        // Being drawn with two vertices: a line; from three on, the closed outline.
        return pts.length >= 3 ? [{ pts, closed: true, fill: true }] : pts.length === 2 ? [{ pts }] : [];
      default:
        return [];
    }
  }

  // Image-space handle positions. Rect: corners TL, TR, BR, BL of the stored box (p0 = TL-ish, p1 = BR-ish, not
  // normalised); ellipse: left, right, top, bottom; freehand has none (move only).
  function handlePoints(type, pts) {
    if (type === "rect" && pts.length >= 2) return [[pts[0][0], pts[0][1]], [pts[1][0], pts[0][1]], [pts[1][0], pts[1][1]], [pts[0][0], pts[1][1]]];
    if (type === "ellipse" && pts.length >= 2) {
      const cx = (pts[0][0] + pts[1][0]) / 2;
      const cy = (pts[0][1] + pts[1][1]) / 2;
      return [[pts[0][0], cy], [pts[1][0], cy], [cx, pts[0][1]], [cx, pts[1][1]]];
    }
    if (type === "freehand") return [];
    if (type === "count") return pts.slice(0, 1);
    return pts.slice();
  }

  // New image-space points after dragging handle `index` to `p`.
  function applyHandleEdit(type, pts, index, p) {
    const out = pts.map((q) => q.slice());
    if (type === "rect") {
      if (index === 0) out[0] = [p[0], p[1]];
      else if (index === 1) { out[1][0] = p[0]; out[0][1] = p[1]; }
      else if (index === 2) out[1] = [p[0], p[1]];
      else if (index === 3) { out[0][0] = p[0]; out[1][1] = p[1]; }
      return out;
    }
    if (type === "ellipse") {
      if (index === 0) out[0][0] = p[0];
      else if (index === 1) out[1][0] = p[0];
      else if (index === 2) out[0][1] = p[1];
      else if (index === 3) out[1][1] = p[1];
      return out;
    }
    if (index >= 0 && index < out.length) out[index] = [p[0], p[1]];
    return out;
  }

  const translatePoints = (pts, dx, dy) => pts.map((p) => [p[0] + dx, p[1] + dy]);

  // At most `max` points, evenly picked, first and last kept.
  function simplifyPath(pts, max = FREEHAND_MAX_POINTS) {
    if (pts.length <= max) return pts.slice();
    const out = [];
    for (let i = 0; i < max; i++) out.push(pts[Math.round((i * (pts.length - 1)) / (max - 1))]);
    return out;
  }

  // ---- display list (shared by the SVG overlay and the snapshot canvas) ----------------------------------------------

  /**
   * entries: [{record, imgPts}] (imgPts: the record's points in the pane's image space). project: image -> screen.
   * -> groups [{id, type, selected, aria, polys: [{pts, closed, fill}], ticks: [[a, b]], heads: [[tip, l, r]],
   *             label: {x, y, anchor, lines} | null, handles: [[x, y]]}]
   */
  // noteOf(record): a line more for its label, or "", or several lines. A count point is a dot of its class's colour (dots).
  function buildDisplayList(entries, { project, areaWidth = Infinity, areaHeight = Infinity, selectedId = null, noteOf = null } = {}) {
    return entries.map(({ record, imgPts }) => {
      const polys = shapePolylines(record.type, imgPts).map((poly) => ({ ...poly, pts: poly.pts.map(project) }));
      const ticks = [];
      const heads = [];
      // Short perpendicular end caps on lengths and Cobb lines (6 px each side), an arrowhead at an arrow's tip (point 0).
      if (record.type === "length" || record.type === "cobb") {
        for (const poly of polys) {
          const [a, b] = poly.pts;
          const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (d < 1e-6) continue;
          const nx = (-(b[1] - a[1]) / d) * 6;
          const ny = ((b[0] - a[0]) / d) * 6;
          for (const p of [a, b]) ticks.push([[p[0] - nx, p[1] - ny], [p[0] + nx, p[1] + ny]]);
        }
      } else if (record.type === "arrow" && polys.length) {
        const [tip, tail] = polys[0].pts;
        const d = Math.hypot(tail[0] - tip[0], tail[1] - tip[1]);
        if (d > 1e-6) {
          const ux = (tail[0] - tip[0]) / d;
          const uy = (tail[1] - tip[1]) / d;
          const len = 12;
          const wid = 5;
          heads.push([tip, [tip[0] + ux * len - uy * wid, tip[1] + uy * len + ux * wid], [tip[0] + ux * len + uy * wid, tip[1] + uy * len - ux * wid]]);
        }
      }
      const desc = describe(record);
      const notes = [].concat((noteOf && noteOf(record)) || []).filter(Boolean);
      if (notes.length) Object.assign(desc, { lines: [...desc.lines, ...notes], aria: `${desc.aria}, ${notes.join(", ")}` });
      const dots = record.type === "count" && imgPts.length ? [{ at: project(imgPts[0]), color: COUNT_COLORS[classOf(record)] }] : [];
      const screenPts = polys.reduce((acc, poly) => acc.concat(poly.pts), []);
      let label = null;
      if (record.type === "text" && imgPts.length) {
        const p = project(imgPts[0]);
        // Vertically centred on the point, like the text field it was typed into.
        label = { x: p[0], y: p[1], anchor: "start", lines: desc.lines, baseline: "middle" };
      } else if (desc.lines.length && screenPts.length) {
        const b = bounds(screenPts);
        const width = Math.max(...desc.lines.map((l) => l.length)) * STYLE.fontSize * 0.6;
        let x = b.maxX + 8;
        let anchor = "start";
        if (x + width > areaWidth - 4) {
          if (b.minX - 8 - width >= 4) {
            x = b.minX - 8;
            anchor = "end";
          } else {
            x = Math.max(4, areaWidth - 4 - width); // neither side has room: inside the area, over the shape
          }
        }
        let y = isRoi(record.type) ? b.minY : (b.minY + b.maxY) / 2 - ((desc.lines.length - 1) * STYLE.lineHeight) / 2;
        y = Math.max(STYLE.lineHeight, Math.min(y, areaHeight - desc.lines.length * STYLE.lineHeight));
        label = { x, y, anchor, lines: desc.lines, baseline: "middle" };
      }
      return {
        id: record.id,
        type: record.type,
        selected: record.id === selectedId,
        aria: desc.aria,
        color: (record.label && record.label.color) || null,
        dashed: !!(record.label && record.label.dashed),
        polys,
        ticks,
        heads,
        dots,
        label,
        handles: handlePoints(record.type, imgPts).map(project),
      };
    });
  }

  // A display list moved by (dx, dy): a cell's groups, built in the cell's own px, placed in the pane's.
  function offsetGroups(groups, dx, dy) {
    const at = (p) => [p[0] + dx, p[1] + dy];
    return groups.map((g) => ({
      ...g,
      polys: g.polys.map((poly) => ({ ...poly, pts: poly.pts.map(at) })),
      ticks: g.ticks.map((t) => t.map(at)),
      heads: g.heads.map((h) => h.map(at)),
      dots: (g.dots || []).map((d) => ({ ...d, at: at(d.at) })),
      label: g.label ? { ...g.label, x: g.label.x + dx, y: g.label.y + dy } : null,
      handles: g.handles.map(at),
    }));
  }

  function segmentDistance(p, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    const t = len2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }

  // Label box (screen) of a group, estimated from the font size.
  function labelBox(label) {
    if (!label || !label.lines.length) return null;
    const width = Math.max(...label.lines.map((l) => l.length)) * STYLE.fontSize * 0.6;
    const height = label.lines.length * STYLE.lineHeight;
    const x0 = label.anchor === "end" ? label.x - width : label.x;
    const y0 = label.baseline === "top" ? label.y : label.y - STYLE.lineHeight / 2;
    return { x0, y0, x1: x0 + width, y1: y0 + height };
  }

  /**
   * What is under screen point (x, y): {id, handle} (handle -1 = the shape itself), or null. The selected group's
   * handles win, then any handle, then shapes from the top (last drawn) down; inside a filled ROI counts.
   */
  function hitTest(groups, x, y, { handleRadius = 7, tolerance = 5 } = {}) {
    const p = [x, y];
    const ordered = groups.slice().sort((a, b) => (b.selected ? 1 : 0) - (a.selected ? 1 : 0));
    for (const g of ordered) {
      for (let i = 0; i < g.handles.length; i++) {
        if (Math.hypot(g.handles[i][0] - x, g.handles[i][1] - y) <= handleRadius) return { id: g.id, handle: i };
      }
    }
    for (let k = groups.length - 1; k >= 0; k--) {
      const g = groups[k];
      for (const poly of g.polys) {
        const n = poly.pts.length;
        const segs = poly.closed ? n : n - 1;
        for (let i = 0; i < segs; i++) {
          if (segmentDistance(p, poly.pts[i], poly.pts[(i + 1) % n]) <= tolerance) return { id: g.id, handle: -1 };
        }
        if (poly.fill && n >= 3 && pointInPolygon(x, y, poly.pts)) return { id: g.id, handle: -1 };
      }
      const box = labelBox(g.label);
      if (box && x >= box.x0 - 2 && x <= box.x1 + 2 && y >= box.y0 - 2 && y <= box.y1 + 2) return { id: g.id, handle: -1 };
    }
    return null;
  }

  // ---- drawing ------------------------------------------------------------------------------------------------------

  const SVG_NS = "http://www.w3.org/2000/svg";

  function svgEl(doc, name, attrs) {
    const el = doc.createElementNS(SVG_NS, name);
    for (const k of Object.keys(attrs || {})) el.setAttribute(k, attrs[k]);
    return el;
  }
  const ptsAttr = (pts) => pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");

  // Replaces `svg`'s children with `groups`. Handles only for the selected group (and only when `showHandles`).
  function drawGroupsSvg(svg, groups, { showHandles = true } = {}) {
    const doc = svg.ownerDocument;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    for (const g of groups) {
      const color = g.selected ? STYLE.selected : g.color || STYLE.stroke;
      const el = svgEl(doc, "g", { class: `measure measure-${g.type}${g.selected ? " measure-selected" : ""}`, "data-id": g.id, role: "img", "aria-label": g.aria });
      const title = svgEl(doc, "title");
      title.textContent = g.aria;
      el.appendChild(title);
      const strokes = [];
      for (const poly of g.polys) strokes.push({ tag: poly.closed ? "polygon" : "polyline", pts: poly.pts, fill: poly.fill });
      for (const t of g.ticks) strokes.push({ tag: "polyline", pts: t });
      for (const pass of ["halo", "line"]) {
        for (const s of strokes) {
          el.appendChild(svgEl(doc, s.tag, {
            points: ptsAttr(s.pts),
            fill: pass === "line" && s.fill ? g.color || STYLE.fill : "none",
            ...(pass === "line" && s.fill && g.color ? { "fill-opacity": 0.1 } : {}),
            ...(pass === "line" && g.dashed ? { "stroke-dasharray": DASHES.join(" ") } : {}),
            stroke: pass === "halo" ? STYLE.halo : color,
            "stroke-width": pass === "halo" ? STYLE.haloWidth : STYLE.lineWidth,
            "stroke-linejoin": "round",
            "stroke-linecap": "round",
            class: pass === "halo" ? "measure-halo" : "measure-line",
          }));
        }
      }
      for (const h of g.heads) el.appendChild(svgEl(doc, "polygon", { points: ptsAttr(h), fill: color, stroke: STYLE.halo, "stroke-width": 1, class: "measure-head" }));
      for (const d of g.dots || []) {
        el.appendChild(svgEl(doc, "circle", {
          cx: d.at[0].toFixed(1), cy: d.at[1].toFixed(1), r: g.selected ? STYLE.dotRadius + 1.5 : STYLE.dotRadius, fill: d.color,
          stroke: g.selected ? STYLE.selected : STYLE.halo, "stroke-width": g.selected ? 2 : 1.5, class: "measure-dot",
        }));
      }
      if (g.label && g.label.lines.length) {
        const text = svgEl(doc, "text", {
          x: g.label.x.toFixed(1),
          y: g.label.y.toFixed(1),
          "text-anchor": g.label.anchor,
          "dominant-baseline": g.label.baseline === "top" ? "hanging" : "middle",
          fill: STYLE.text,
          stroke: STYLE.halo,
          "stroke-width": 3,
          "paint-order": "stroke",
          "font-size": STYLE.fontSize,
          class: "measure-label",
        });
        g.label.lines.forEach((line, i) => {
          const span = svgEl(doc, "tspan", { x: g.label.x.toFixed(1), dy: i === 0 ? 0 : STYLE.lineHeight });
          span.textContent = line;
          text.appendChild(span);
        });
        el.appendChild(text);
      }
      // A text annotation shows selection by colour only (a handle would sit on its first letter); drag the text.
      if (showHandles && g.selected && g.type !== "text" && g.type !== "count") {
        for (const h of g.handles) {
          el.appendChild(svgEl(doc, "circle", { cx: h[0].toFixed(1), cy: h[1].toFixed(1), r: STYLE.handleRadius, fill: "#111", stroke: STYLE.selected, "stroke-width": 1.5, class: "measure-handle" }));
        }
      }
      svg.appendChild(el);
    }
  }

  // Same drawing on a 2D canvas context laid out in the pane's CSS pixels (the snapshot compositor). No handles.
  function drawGroupsCanvas(ctx, groups) {
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const path = (pts, closed) => {
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      if (closed) ctx.closePath();
    };
    for (const g of groups) {
      const strokes = g.polys.map((poly) => ({ pts: poly.pts, closed: poly.closed, fill: poly.fill })).concat(g.ticks.map((t) => ({ pts: t })));
      for (const s of strokes) {
        if (s.fill) {
          path(s.pts, true);
          ctx.fillStyle = g.color ? `${g.color}1a` : STYLE.fill;
          ctx.fill();
        }
      }
      for (const pass of ["halo", "line"]) {
        ctx.strokeStyle = pass === "halo" ? STYLE.halo : g.color || STYLE.stroke;
        if (ctx.setLineDash) ctx.setLineDash(pass === "line" && g.dashed ? DASHES : []);
        ctx.lineWidth = pass === "halo" ? STYLE.haloWidth : STYLE.lineWidth;
        for (const s of strokes) {
          path(s.pts, s.closed);
          ctx.stroke();
        }
      }
      for (const h of g.heads) {
        path(h, true);
        ctx.fillStyle = g.color || STYLE.stroke;
        ctx.fill();
      }
      for (const d of g.dots || []) {
        ctx.beginPath();
        ctx.arc(d.at[0], d.at[1], STYLE.dotRadius, 0, 2 * Math.PI);
        ctx.fillStyle = d.color;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = STYLE.halo;
        ctx.stroke();
      }
      if (g.label && g.label.lines.length) {
        ctx.font = STYLE.font;
        ctx.textAlign = g.label.anchor === "end" ? "right" : "left";
        ctx.textBaseline = g.label.baseline === "top" ? "top" : "middle";
        ctx.lineWidth = 3;
        ctx.strokeStyle = STYLE.halo;
        ctx.fillStyle = STYLE.text;
        g.label.lines.forEach((line, i) => {
          const y = g.label.y + i * STYLE.lineHeight;
          ctx.strokeText(line, g.label.x, y);
          ctx.fillText(line, g.label.x, y);
        });
      }
    }
    ctx.restore();
  }

  // ---- toolbar icons (inline SVG, currentColor) ----------------------------------------------------------------------

  const ICONS = Object.freeze({
    length: '<path d="M2 14 14 2M1 11.5 4.5 15M11.5 1 15 4.5"/>',
    angle: '<path d="M14 3 3 13h11"/><path d="M7 13a4 4 0 0 0-1.2-2.9"/>',
    cobb: '<path d="M1.5 4.5 14.5 7M1.5 13 14.5 9.5"/>',
    ellipse: '<ellipse cx="8" cy="8" rx="6.5" ry="4.5"/>',
    rect: '<rect x="2" y="3.5" width="12" height="9"/>',
    freehand: '<path d="M3 9c-1-4 3-6 6-5s5 3 3 6-5 4-7 3-1.5-2-2-4z"/>',
    polygon: '<path d="M3 4 11 2.5 14 9 8 13.5 2 10z"/>',
    count: '<circle cx="4.5" cy="5" r="1.6"/><circle cx="11" cy="4" r="1.6"/><circle cx="7.5" cy="11.5" r="1.6"/>',
    arrow: '<path d="M13.5 13.5 3 3M3 3h5M3 3v5"/>',
    text: '<path d="M3 3h10M8 3v10M6 13h4"/>',
  });
  function iconSvg(tool) {
    return `<svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[tool] || ICONS.length}</svg>`;
  }

  // ---- the per-pane overlay (browser only) --------------------------------------------------------------------------

  let overlaySeq = 0; // unique clip-path ids per overlay (tile mode)
  const WSM_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.77.1.6"; // VL Whole Slide Microscopy Image Storage
  const globalFn = (name) => (typeof DV[name] === "function" ? DV[name] : null);

  class MeasurementOverlay {
    constructor(controller) {
      this.c = controller;
      MeasurementOverlay.instances.add(this);
      this.doc = controller.doc;
      this.win = controller.win;
      this.area = controller.$root.find(".viewport-area")[0];
      this.svg = this.area.querySelector(".viewer-measurements");
      if (!this.svg) {
        this.svg = svgEl(this.doc, "svg", { class: "viewer-measurements" });
        this.area.appendChild(this.svg);
      }
      this.svg.setAttribute("role", "group");
      this.svg.setAttribute("aria-label", tr("Measurements"));
      this.live = this.area.querySelector(".viewer-measure-live");
      if (!this.live) {
        this.live = this.doc.createElement("div");
        this.live.className = "viewer-measure-live sr-only";
        this.live.setAttribute("aria-live", "polite");
        this.area.appendChild(this.live);
      }
      this.selectedId = null;
      this.pending = null; // a shape being created
      this.byFinger = false; // the press being handled is a finger's (src/viewer/touch-input.js): handles are larger targets
      this.drag = null; // an existing shape being moved/edited
      this.textInput = null;
      this.lastTool = "length";
      this.countClass = 0; // the class this pane's count points get
      this.groups = [];
      this.ctx = null;
      const store = this.store();
      this._unsubscribe = store ? store.on(() => this.render()) : () => {};
      this._onMove = (e) => this._handleMove(e);
      this._onUp = (e) => this._handleUp(e);
      this._onDblClick = (e) => this._handleDblClick(e);
      this.win.addEventListener("mousemove", this._onMove);
      this.win.addEventListener("mouseup", this._onUp);
      this.area.addEventListener("dblclick", this._onDblClick);
    }

    // Whether the store holds a measurement of the slide this pane shows.
    hasSlideRecords() {
      const store = this.store();
      const sv = this.c.slideViewport;
      if (!store || !sv || !sv.slide || !sv.slide.base) return false;
      return store.list({ studyUid: sv._study }).some((r) => r.space === "slide" && r.sopUid === sv.slide.base.sop);
    }

    destroy() {
      MeasurementOverlay.instances.delete(this);
      this._unsubscribe();
      this.win.removeEventListener("mousemove", this._onMove);
      this.win.removeEventListener("mouseup", this._onUp);
      this.area.removeEventListener("dblclick", this._onDblClick);
      this._closeTextInput();
    }

    store() {
      const s = this.c.studyStore;
      return s && typeof s.getMeasurementStore === "function" ? s.getMeasurementStore() : null;
    }

    tool() {
      const mode = this.c.viewerToolMode;
      return typeof mode === "string" && mode.startsWith("measure-") && TOOLS[mode.slice(8)] ? mode.slice(8) : null;
    }

    // The pane's tile mode while it shows a grid, else null.
    _tiles() {
      const t = this.c.tileMode;
      return t && t.active ? t : null;
    }

    // What the pane shows, in measurement terms, or null (nothing measurable: no image, PDF/SR/KOS document, ...).
    // In tile mode, cell `cell`'s image (default: the cell a drawing or drag is on, else the first tile).
    context({ cell } = {}) {
      const c = this.c;
      if (!c.studyEntry || !c.selectedSeries) return null;
      const rect = DV.ownRect(this.area);
      if (!(rect.width > 0) || !(rect.height > 0)) return null;
      const st = c.viewerImageState;
      const sv = c.slideViewport;
      if (sv && sv.active && sv.slide && sv.slide.base) {
        // A slide: points are base-level pixels, mapped to the pane by the slide viewport's camera (whatever level is drawn).
        const slide = sv.slide;
        const sp = slide.pixelSpacingMm;
        const g = c.selectedSeries.slide;
        const baseInstance = g ? [...(g.levels || []), ...(g.members || [])].find((inst) => inst && inst.sopInstanceUID === slide.base.sop) : null;
        return {
          mode: "slide",
          rect,
          studyUid: sv._study || c.studyEntry.studyInstanceUID,
          seriesUid: c.selectedSeries.seriesInstanceUID,
          seriesNumber: c.selectedSeries.seriesNumber,
          modality: "SM",
          sopUid: slide.base.sop,
          sopClass: (baseInstance && baseInstance.sopClassUID) || WSM_SOP_CLASS,
          imageWidth: slide.base.columns,
          imageHeight: slide.base.rows,
          projection: { toScreen: (p) => sv.baseToScreen(p), toImage: (q) => sv.screenToBase(q), scale: sv.camera.scale },
          calibration: sp ? { rowMm: sp[0], colMm: sp[1], calibrated: true, source: "slide" } : null,
          toImage: (p) => p,
          fromImage: (q) => [q[0], q[1]],
        };
      }
      const view = { areaWidth: rect.width, areaHeight: rect.height, zoom: st.zoom, panX: st.panX, panY: st.panY, rotation: st.rotation, flipH: st.flipH, flipV: st.flipV };
      const studyUid = c.studyEntry.studyInstanceUID;
      const inst = c.getSelectedImageInstance();
      const home = inst ? c._seriesEntryForInstance(inst) : null;
      const md = inst ? c.findInstanceMetadataBySop(inst.seriesInstanceUID, inst.sopInstanceUID) || {} : {};
      const modality = String((inst && inst.modality) || md.Modality || "").trim().toUpperCase();
      const seriesNumber = home ? home.seriesNumber : c.selectedSeries.seriesNumber;
      if (c.mprController && c.mprController.active) {
        const resolve = globalFn("plgResolvePaneBasis");
        const toPixel = globalFn("plgPixelFromPatientPoint");
        const fromPixel = globalFn("plgPatientPointFromPixel");
        const basis = resolve ? resolve(c) : null;
        if (!basis || basis.mode !== "mpr" || !toPixel || !fromPixel) return null;
        return {
          mode: "mpr",
          rect,
          studyUid,
          seriesUid: (inst && inst.seriesInstanceUID) || (home || c.selectedSeries).seriesInstanceUID,
          seriesNumber,
          modality,
          basis,
          imageWidth: basis.width,
          imageHeight: basis.height,
          projection: makeProjection({ ...view, imageWidth: basis.width, imageHeight: basis.height }),
          toImage: (p) => {
            const r = toPixel(basis, p);
            return [r.px, r.py];
          },
          fromImage: (q) => fromPixel(basis, q[0], q[1]),
        };
      }
      if (!inst || !c.isImageSelectionActive()) return null;
      const tiles = this._tiles();
      if (tiles) return this._cellContext(tiles, cell != null ? cell : this._editCell(tiles), rect, st);
      return this._imageContext(inst, c.selectedFrameIndex || 0, view, rect);
    }

    // A "2d" context for image `inst`, frame `frameIndex`, drawn with `view` (makeProjection's area and view): the 1x1
    // pane's, and each tile's (_cellContext). null without Columns/Rows.
    _imageContext(inst, frameIndex, view, rect) {
      const c = this.c;
      const md = c.findInstanceMetadataBySop(inst.seriesInstanceUID, inst.sopInstanceUID) || {};
      const width = Number(md.Columns);
      const height = Number(md.Rows);
      if (!(width > 0) || !(height > 0)) return null;
      const home = c._seriesEntryForInstance(inst);
      return {
        mode: "2d",
        rect,
        studyUid: c.studyEntry.studyInstanceUID,
        seriesUid: inst.seriesInstanceUID,
        sopUid: inst.sopInstanceUID,
        sopClass: inst.sopClassUID,
        frameIndex,
        frameCount: typeof DV.getFrameCountForInstance === "function" ? DV.getFrameCountForInstance(inst) : 1, // eslint-disable-line no-undef
        instanceNumber: inst.InstanceNumber,
        seriesNumber: home ? home.seriesNumber : c.selectedSeries.seriesNumber,
        modality: String(inst.modality || md.Modality || "").trim().toUpperCase(),
        metadata: md,
        imageWidth: width,
        imageHeight: height,
        projection: makeProjection({ ...view, imageWidth: width, imageHeight: height }),
        toImage: (p) => p,
        fromImage: (q) => [q[0], q[1]],
      };
    }

    // Tile mode: cell `index`'s image or frame as a "2d" context (_imageContext with the cell as the area), its
    // projection offset by the cell's origin into the area's px; `cell` is the cell's rect.
    _cellContext(tiles, index, rect, st) {
      const c = this.c;
      const position = tiles.cellPosition(index);
      const r = tiles.cellRects()[index];
      if (!position || !r) return null;
      const inst = DV.getSeriesImageInstances(c.selectedSeries)[position.imageIndex]; // eslint-disable-line no-undef
      if (!inst || (typeof c._tileMissing === "function" && c._tileMissing("", inst, position.frameIndex || 0))) return null;
      const view = { areaWidth: r.w, areaHeight: r.h, zoom: st.zoom, panX: st.panX, panY: st.panY, rotation: st.rotation, flipH: st.flipH, flipV: st.flipV };
      const ctx = this._imageContext(inst, position.frameIndex || 0, view, rect);
      if (!ctx) return null;
      const local = ctx.projection;
      ctx.cell = { index, x: r.x, y: r.y, w: r.w, h: r.h };
      ctx.projection = {
        scale: local.scale,
        toScreen: (p) => {
          const q = local.toScreen(p);
          return [q[0] + r.x, q[1] + r.y];
        },
        toImage: (q) => local.toImage([q[0] - r.x, q[1] - r.y]),
      };
      return ctx;
    }

    // Tile mode: the context of every cell showing an image, in cell order.
    _cellContexts(tiles) {
      const rect = DV.ownRect(this.area);
      const st = this.c.viewerImageState;
      return tiles.cellRects().map((_, i) => this._cellContext(tiles, i, rect, st)).filter(Boolean);
    }

    // A half-drawn shape, a drag or an open text field.
    get isEditing() {
      return !!(this.pending || this.drag || this.textInput);
    }

    // Tile mode: what a drawing, drag or text field in progress is on ({ sopUid, frameIndex }), or null.
    _editTargetNow() {
      if (!this.isEditing) return null;
      return this._editTarget || null;
    }

    // Tile mode: the cell showing the image a drawing or drag is on (it moves with its image), else the first tile.
    _editCell(tiles) {
      const target = this._editTargetNow();
      if (!target) return 0;
      const ctx = this._cellContexts(tiles).find((x) => x.sopUid === target.sopUid && x.frameIndex === target.frameIndex);
      return ctx ? ctx.cell.index : -1;
    }

    // A point kept inside the context's cell (tile mode): a drawing never leaves the tile it started in.
    _clampToCell(ctx, s) {
      const r = ctx && ctx.cell;
      if (!r) return s;
      return [Math.max(r.x, Math.min(r.x + r.w, s[0])), Math.max(r.y, Math.min(r.y + r.h, s[1]))];
    }

    visibleRecords(ctx) {
      const store = this.store();
      if (!store || !ctx) return [];
      if (ctx.mode === "slide") return store.forImage(ctx.studyUid, ctx.sopUid, null).filter((r) => r.space === "slide");
      if (ctx.mode === "2d") {
        const list = store.forImage(ctx.studyUid, ctx.sopUid, ctx.frameIndex).filter((r) => r.space !== "slide");
        // A presentation state shown in the pane draws what is in it. Of one that the viewer saved and has read back
        // the records are drawn here instead, as they read now (viewport-controller.js leaves the saved ones out).
        const { activePresentationStatePlan: plan } = this.c;
        const pr = !!plan && plan.referencedSopSet.has(ctx.sopUid);
        return pr ? list.filter((r) => !r.gsps || this.c.isRecordOfPresentationState(r)) : list;
      }
      return store.forMpr(ctx.studyUid, ctx.seriesUid).filter((r) => isSamePlane(r.plane, ctx.basis));
    }

    _sameTarget(record, ctx) {
      if (!record || !ctx || record.studyUid !== ctx.studyUid) return false;
      if (ctx.mode === "slide") return record.space === "slide" && record.sopUid === ctx.sopUid;
      if (ctx.mode === "2d") return record.space !== "patient" && record.space !== "slide" && record.sopUid === ctx.sopUid && isOnFrame(record, ctx.frameIndex);
      return record.space === "patient" && record.seriesUid === ctx.seriesUid && isSamePlane(record.plane, ctx.basis);
    }

    // Calibration for image points of a 2D record (the ultrasound rule depends on where the points are).
    _calibrate(ctx, imgPts) {
      if (ctx.mode === "slide") return ctx.calibration ? { ...ctx.calibration } : null;
      return ctx.mode === "2d" ? resolveCalibration(ctx.metadata, { frameIndex: ctx.frameIndex, points: imgPts }) : null;
    }

    _newRecord(ctx, type, imgPts) {
      const c = this.c;
      let view = null;
      try {
        view = ctx.mode === "slide" ? null : c.getViewState({});
      } catch (err) {
        view = null;
      }
      const record = {
        id: newMeasurementId(),
        type,
        studyUid: ctx.studyUid,
        seriesUid: ctx.seriesUid,
        seriesNumber: ctx.seriesNumber,
        modality: ctx.modality,
        space: ctx.mode === "mpr" ? "patient" : ctx.mode === "slide" ? "slide" : "image",
        points: imgPts.map(ctx.fromImage),
        text: "",
        view,
        stats: null,
        statsState: null,
        statsSig: null,
        geom: 1,
      };
      if (ctx.mode === "slide") {
        Object.assign(record, { sopUid: ctx.sopUid, sopClass: ctx.sopClass, frameIndex: 0, cal: this._calibrate(ctx, imgPts), uid: newTrackingUid() });
      } else if (ctx.mode === "2d") {
        Object.assign(record, { sopUid: ctx.sopUid, sopClass: ctx.sopClass, frameIndex: ctx.frameIndex, frameCount: ctx.frameCount, instanceNumber: ctx.instanceNumber, cal: this._calibrate(ctx, imgPts) });
      } else {
        const b = ctx.basis;
        record.plane = { origin: b.origin.slice(), rowDir: b.rowDir.slice(), colDir: b.colDir.slice(), normal: b.normal.slice(), spacingMm: b.mmPerPxCol };
        // The image under the plane: of a series of several volumes it says which one the plane is in.
        const under = this.c.getSelectedImageInstance && this.c.getSelectedImageInstance();
        if (under) record.planeSop = under.sopInstanceUID;
      }
      // Drawn with the tool that an extension gave the left button: it is the extension's, which keeps it (no draft, no save).
      const pen = DV.viewerConfig && DV.viewerConfig.penFor ? DV.viewerConfig.penFor(type) : null;
      if (pen) Object.assign(record, { extension: pen.extension, label: pen.label });
      else if (this._drawsOnAllFrames(type, ctx)) record.allFrames = true;
      return record;
    }

    // ---- painting ----

    render() {
      const tiles = this._tiles();
      if (tiles && this.c.studyEntry && this.c.selectedSeries && this.c.isImageSelectionActive()) {
        this._renderCells(tiles);
        this._tellCurve(null);
        return;
      }
      const ctx = this.context();
      this.ctx = ctx;
      if (!ctx) {
        this.groups = [];
        while (this.svg.firstChild) this.svg.removeChild(this.svg.firstChild);
        this._paintPanel(null, []);
        this._tellCurve(null);
        return;
      }
      // A shape being drawn or dragged belongs to the image/plane it started on; scrolling away drops it.
      if (this.pending && this.pending.record && !this._sameTarget(this.pending.record, ctx)) this.pending = null;
      if (this.drag && !this._sameTarget(this.drag.record, ctx)) this.drag = null;
      const records = this.visibleRecords(ctx);
      this._seen(ctx, records);
      // A slide has no pixel read-back: its ROIs show the area only.
      if (!this.drag && !this.pending && ctx.mode !== "slide") this._ensureStats(ctx, records);
      const entries = records.map((r) => {
        const record = this.drag && this.drag.id === r.id ? this.drag.record : r;
        return { record, imgPts: record.points.map(ctx.toImage) };
      });
      if (this.pending) entries.push({ record: this.pending.record, imgPts: this.pending.record.points.map(ctx.toImage) });
      this.groups = buildDisplayList(entries, { project: ctx.projection.toScreen, areaWidth: ctx.rect.width, areaHeight: ctx.rect.height, selectedId: this.selectedId, noteOf: this._notesOf(ctx, records) });
      drawGroupsSvg(this.svg, this.groups);
      this._paintPanel(ctx, records);
      if (ctx.mode === "slide" && this.c.slideHud && typeof this.c.slideHud.updateCount === "function") this.c.slideHud.updateCount();
      this._tellCurve(ctx);
    }

    // The regions as they are now, for their curve over time (time-curve.js).
    _tellCurve(ctx) {
      const { time } = this.c;
      if (time && time.curve) time.curve.painted(ctx, this.drag ? this.drag.record : null);
    }

    // The lines a label gets besides its value: of a measurement in several versions, which one; of a region, the numbers of the parametric maps that are
    // shown there (PaneMaps.linesOf), and on a slide the count points inside it (countLines). null: none.
    _notesOf(ctx, records) {
      const versions = this._versionNotes();
      const points = ctx && ctx.mode === "slide" ? records.filter((r) => r.type === "count") : [];
      const { maps } = this.c.segmentationLayer || {};
      const hasMaps = !!ctx && !!maps && maps.parts.length > 0;
      if (!points.length && !hasMaps) return versions;
      return (r) => [...(versions ? [versions(r)] : []), ...(isRoi(r.type) && hasMaps ? maps.linesOf(ctx, r) : []), ...(isRoi(r.type) && points.length ? countLines(r, points) : [])];
    }

    // record.outdated: its image was replaced or withdrawn since (viewer-main.js). On the one that is there now the reader
    // sees it again. If that has another pixel spacing the reader's own measurement is of that from then on, which is a change
    // to be saved; another reader's stays what was stored.
    _seen(ctx, records) {
      if (!records.some((r) => r.outdated) || !this.c.pictureShown) return;
      const { studyArrival } = DV;
      for (const r of records) {
        const isBehind = studyArrival && r.sopUid && studyArrival.isBehind(r.studyUid, r.sopUid); // it is read again soon
        if (!r.outdated || isBehind) continue;
        const cal = ctx.mode === "2d" && r.cal && !r.readOnly ? this._calibrate(ctx, r.points) : null;
        if (!cal || isSameCalibration(r.cal, cal)) {
          this.store().update(r.id, { outdated: false }, { silent: true });
          continue;
        }
        this.store().update(r.id, { outdated: false, cal, geom: (r.geom || 0) + 1 }, { silent: true });
        // Who listens draws again, which can't be done in the middle of a drawing.
        Promise.resolve().then(() => this.store() && this.store().update(r.id, {}));
      }
    }

    // Of a measurement with several versions (record.versionOf), each says so on its label.
    _versionNotes() {
      const all = this.store() ? this.store().list() : [];
      return all.some((r) => r.versionOf) ? (r) => versionNote(r, all) : null;
    }

    // Tile mode: each cell's records (and the drawing or drag on its image) in the cell's own <g>, clipped to the cell.
    // this.ctx is the cell a drawing or drag is on, else the first tile's; this.groups every cell's groups, tagged `cell`.
    _renderCells(tiles) {
      const ctxs = this._cellContexts(tiles);
      const target = this._editTargetNow();
      const editCtx = target ? ctxs.find((x) => x.sopUid === target.sopUid && x.frameIndex === target.frameIndex) || null : null;
      // A drawing or drag whose image scrolled out of the grid is dropped, as scrolling away drops it in 1x1; so is an
      // open text field, unplaced. A field whose image moved to another cell moves with it.
      if (target && !editCtx) {
        this.pending = null;
        this.drag = null;
        this._closeTextInput();
      } else if (this.textInput && editCtx && this.textInput.ctx && this.textInput.ctx.cell && this.textInput.ctx.cell.index !== editCtx.cell.index) {
        const t = this.textInput;
        t.input.style.left = `${Math.round(parseFloat(t.input.style.left) + editCtx.cell.x - t.ctx.cell.x)}px`;
        t.input.style.top = `${Math.round(parseFloat(t.input.style.top) + editCtx.cell.y - t.ctx.cell.y)}px`;
        t.ctx = editCtx;
      }
      this.ctx = editCtx || ctxs[0] || null;
      while (this.svg.firstChild) this.svg.removeChild(this.svg.firstChild);
      const defs = svgEl(this.doc, "defs");
      this.svg.appendChild(defs);
      const all = [];
      const shown = [];
      if (!this._clipId) this._clipId = `measure-cell-${++overlaySeq}`;
      for (const ctx of ctxs) {
        const records = this.visibleRecords(ctx);
        this._seen(ctx, records);
        shown.push(...records);
        const entries = records.map((r) => {
          const record = this.drag && this.drag.id === r.id ? this.drag.record : r;
          return { record, imgPts: record.points.map(ctx.toImage) };
        });
        if (this.pending && this.pending.record && ctx === editCtx) entries.push({ record: this.pending.record, imgPts: this.pending.record.points.map(ctx.toImage) });
        if (!entries.length) continue;
        const groups = this._cellGroups(ctx, entries, this.selectedId);
        groups.forEach((g) => { g.cell = ctx.cell.index; });
        all.push(...groups);
        const id = `${this._clipId}-${ctx.cell.index}`;
        const clip = svgEl(this.doc, "clipPath", { id });
        clip.appendChild(svgEl(this.doc, "rect", { x: ctx.cell.x, y: ctx.cell.y, width: ctx.cell.w, height: ctx.cell.h }));
        defs.appendChild(clip);
        const g = svgEl(this.doc, "g", { class: "measure-cell", "data-cell": ctx.cell.index, "clip-path": `url(#${id})` });
        this.svg.appendChild(g);
        drawGroupsSvg(g, groups);
      }
      this.groups = all;
      this._paintPanel(ctxs[0] || null, shown);
    }

    // A cell's display list: laid out in the cell's own px (labels kept inside it), then placed at the cell's origin. An ROI
    // with no statistics yet says where they are read ("Statistics in 1×1").
    _cellGroups(ctx, entries, selectedId) {
      const { x, y, w, h } = ctx.cell;
      entries = entries.map((e) => {
        const r = e.record;
        const pending = isRoi(r.type) && !r.allFrames && !(r.stats && Number.isFinite(r.stats.mean)) && r.statsState !== "unavailable";
        return pending ? { ...e, record: { ...r, statsState: "tiles" } } : e;
      });
      const project = (p) => {
        const q = ctx.projection.toScreen(p);
        return [q[0] - x, q[1] - y];
      };
      return offsetGroups(buildDisplayList(entries, { project, areaWidth: w, areaHeight: h, selectedId, noteOf: this._versionNotes() }), x, y);
    }

    // Snapshot / Save Image: the committed measurements of what the pane shows, no handles or half-drawn shapes.
    drawToCanvas(ctx2d) {
      const tiles = this._tiles();
      if (tiles) {
        for (const ctx of this._cellContexts(tiles)) {
          const entries = this.visibleRecords(ctx).map((record) => ({ record, imgPts: record.points.map(ctx.toImage) }));
          if (!entries.length) continue;
          ctx2d.save();
          ctx2d.beginPath();
          ctx2d.rect(ctx.cell.x, ctx.cell.y, ctx.cell.w, ctx.cell.h);
          ctx2d.clip();
          drawGroupsCanvas(ctx2d, this._cellGroups(ctx, entries, null));
          ctx2d.restore();
        }
        return;
      }
      const ctx = this.context();
      if (!ctx) return;
      const entries = this.visibleRecords(ctx).map((record) => ({ record, imgPts: record.points.map(ctx.toImage) }));
      if (!entries.length) return;
      drawGroupsCanvas(ctx2d, buildDisplayList(entries, { project: ctx.projection.toScreen, areaWidth: ctx.rect.width, areaHeight: ctx.rect.height, noteOf: this._notesOf(ctx, entries.map((e) => e.record)) }));
    }

    // ---- ROI statistics from the resident GPU texture ----

    _ensureStats(ctx, records) {
      const c = this.c;
      const store = this.store();
      let source = null;
      let pending = false;
      for (const r of records) {
        if (!isRoi(r.type) || r.allFrames) continue;
        if (source === null && ctx.mode === "2d" && typeof c.regionValueSource === "function") {
          source = c.regionValueSource() || false;
          pending = !!source.pending;
          if (pending || source.unavailable) source = false; // unavailable: no numbers, never another texture's
        }
        if (source === null) source = (typeof c._resolveGpuProbeSource === "function" && c._resolveGpuProbeSource()) || false;
        // The image's own values are on their way: no numbers yet, and none missing either.
        if (pending) {
          if (r.statsSig !== "pending") store.update(r.id, { stats: null, statsSig: "pending", statsState: null }, { silent: true });
          continue;
        }
        const meta = source ? source.meta : null;
        const mark = typeof c.shownContentMark === "function" ? c.shownContentMark() : "";
        const sig = mark + (source && meta
          ? `${source.kind}:${meta.width}x${meta.height}:${meta.lossless ? 1 : 0}${meta.downsampled ? 1 : 0}:${source.layer == null ? "" : source.layer}:${r.geom}`
          : `none:${r.geom}`);
        if (r.statsSig === sig) continue;
        let stats = null;
        try {
          stats = source && meta && !meta.isColor ? this._sampleStats(ctx, r, source) : null;
        } catch (err) {
          console.warn("[measurements] ROI statistics failed", err && err.message ? err.message : err);
          stats = null;
        }
        store.update(r.id, { stats, statsSig: sig, statsState: stats ? "ok" : "unavailable" }, { silent: true });
      }
    }

    _sampleStats(ctx, record, source) {
      const meta = source.meta;
      const renderer = source.renderer;
      if (!renderer || typeof renderer.readRegion !== "function") return null;
      const toPhysical = (raw) => raw * meta.rescaleSlope + meta.effectiveIntercept;
      let raws = null;
      let approximate = !meta.lossless || !!meta.downsampled;
      let clipped = false;
      if (ctx.mode === "2d" && (source.kind === "frame" || source.kind === "stack")) {
        raws = sampleImageRoi(record.type, record.points, {
          imageWidth: ctx.imageWidth,
          imageHeight: ctx.imageHeight,
          texWidth: meta.width,
          texHeight: meta.height,
          read: (x, y, w, h) => renderer.readRegion(source.kind, x, y, w, h, source.layer),
        });
        if (meta.width < ctx.imageWidth || meta.height < ctx.imageHeight) approximate = true;
        clipped = leaves(bounds(isPath(record.type) ? record.points : record.points.slice(0, 2)), ctx.imageWidth, ctx.imageHeight);
      } else if (ctx.mode === "mpr" && source.kind === "volume") {
        const sampled = this._sampleVolume(ctx, record, source);
        if (!sampled) return null;
        raws = sampled.values;
        clipped = sampled.clipped;
        if (sampled.stride > 1) approximate = true;
        const voxelMm = Math.min(meta.colSpacingMm || Infinity, meta.rowSpacingMm || Infinity);
        if (ctx.basis.mmPerPxCol > voxelMm * 1.01) approximate = true;
      }
      if (!raws || !raws.length) return null;
      const stats = computeStats(raws.map(toPhysical));
      return { ...stats, approximate, clipped }; // the image's own values: statisticsOf() says what they are
    }

    // An MPR ROI: the pane's pixel centres inside the ROI -> nearest voxel -> one region read per volume layer.
    _sampleVolume(ctx, record, source) {
      const toVoxel = globalFn("pxpVoxelAt");
      const fromPixel = globalFn("plgPatientPointFromPixel");
      if (!toVoxel || !fromPixel) return null;
      const meta = source.meta;
      const imgPts = record.points.map(ctx.toImage);
      const contains = roiContains(record.type, imgPts);
      const b = bounds(isPath(record.type) ? imgPts : imgPts.slice(0, 2));
      const x0 = Math.max(0, Math.floor(b.minX));
      const y0 = Math.max(0, Math.floor(b.minY));
      const x1 = Math.min(ctx.imageWidth, Math.ceil(b.maxX));
      const y1 = Math.min(ctx.imageHeight, Math.ceil(b.maxY));
      const stride = Math.max(1, Math.ceil(Math.sqrt(((x1 - x0) * (y1 - y0)) / 250000)));
      const byLayer = new Map();
      let clipped = leaves(b, ctx.imageWidth, ctx.imageHeight);
      for (let py = y0; py < y1; py += stride) {
        for (let px = x0; px < x1; px += stride) {
          if (!contains(px + 0.5, py + 0.5)) continue;
          const v = toVoxel(meta, fromPixel(ctx.basis, px + 0.5, py + 0.5));
          if (!v) {
            clipped = true; // out of the volume
            continue;
          }
          if (!byLayer.has(v.z)) byLayer.set(v.z, []);
          byLayer.get(v.z).push([v.x, v.y]);
        }
      }
      const out = [];
      for (const [z, cells] of byLayer) {
        const lb = bounds(cells);
        const w = lb.maxX - lb.minX + 1;
        const region = source.renderer.readRegion("volume", lb.minX, lb.minY, w, lb.maxY - lb.minY + 1, z);
        if (!region) return null;
        for (const [vx, vy] of cells) out.push(region[(vy - lb.minY) * w + (vx - lb.minX)]);
      }
      return { values: out, clipped, stride };
    }

    // The slide in the pane closed (or its load ended without it): nothing half-drawn stays. Its measurements stay in the
    // store: they are the reader's work, saved as a slide SR and drafted as any other (measurement-save.js), and are shown
    // again when a pane shows the slide.
    clearSlide() {
      this.pending = null;
      this.drag = null;
      this.selectedId = null;
      this._closeTextInput();
    }

    // ---- selection, list panel, announcements ----

    select(id) {
      if (this.selectedId === id) return;
      this.selectedId = id;
      this.render();
    }

    announce(text) {
      if (!this.live) return;
      this.live.textContent = "";
      // A fresh text node on the next frame, so a repeated identical value is spoken again.
      this.win.requestAnimationFrame(() => {
        this.live.textContent = text;
      });
    }

    _paintPanel(ctx, records) {
      if (!this.c.isActivePane || typeof $ === "undefined") return; // eslint-disable-line no-undef
      const $list = $("#measure-list"); // eslint-disable-line no-undef
      if (!$list.length) return;
      // In tile mode the list and Delete all cover every visible tile, not one image.
      const tiled = !!(this._tiles() && this.c.isImageSelectionActive());
      $("#measure-list-label").text(tiled ? tr("In visible tiles") : tr("On this image")); // eslint-disable-line no-undef
      $("#measure-delete-all").text(tiled ? tr("Delete all in visible tiles") : tr("Delete all on this image")); // eslint-disable-line no-undef
      // The choice of all frames: of the active pane's image, when it has several.
      const isClip = !!ctx && ctx.mode === "2d" && ctx.frameCount > 1;
      $("#measure-all-frames").prop("hidden", !isClip); // eslint-disable-line no-undef
      $("[data-measure-all-frames]").toggleClass("active", !!this.allFrames).attr("aria-pressed", this.allFrames ? "true" : "false"); // eslint-disable-line no-undef
      const tool = this.tool();
      $("[data-measure-tool]").each(function () { // eslint-disable-line no-undef
        this.classList.toggle("active", this.getAttribute("data-measure-tool") === tool);
        this.setAttribute("aria-pressed", this.getAttribute("data-measure-tool") === tool ? "true" : "false");
      });
      $("#btn-tool-measure .measure-tool-icon").html(iconSvg(tool || this.lastTool)); // eslint-disable-line no-undef
      const ownKey = TOOLS[tool || this.lastTool].key;
      const key = DV.viewerConfig ? DV.viewerConfig.keyFor(ownKey) : ownKey;
      const named = TOOLS[tool || this.lastTool].label;
      $("#btn-tool-measure").attr("title", key // eslint-disable-line no-undef
        ? tr("Measure: {tool} ({key}) — draw on the image; Delete removes the selected one", { tool: named, key })
        : tr("Measure: {tool} — draw on the image; Delete removes the selected one", { tool: named }));
      const list = $list[0];
      const listDoc = list.ownerDocument;
      while (list.firstChild) list.removeChild(list.firstChild);
      this._paintCountPanel(ctx && ctx.mode === "slide" ? records : null, listDoc);
      // Count points are listed by class (the count section), not one by one.
      records = records.filter((r) => r.type !== "count");
      if (!ctx) {
        const li = listDoc.createElement("li");
        li.className = "measure-list-empty";
        li.textContent = tr("Nothing measurable in this pane.");
        list.appendChild(li);
        $("#measure-delete-all").prop("disabled", true); // eslint-disable-line no-undef
        return;
      }
      if (!records.length) {
        const li = listDoc.createElement("li");
        li.className = "measure-list-empty";
        li.textContent = ctx.mode === "mpr" ? tr("No measurements on this plane.") : ctx.mode === "slide" ? tr("No measurements on this slide.") : tr("No measurements on this image.");
        list.appendChild(li);
      }
      const all = this.store() ? this.store().list() : records;
      for (const r of records) {
        const d = describe(r);
        const note = [r.allFrames ? tr("all frames") : "", r.readOnly && r.owner ? r.owner : "", versionNote(r, all)].filter(Boolean).join(", ");
        const li = listDoc.createElement("li");
        li.className = `measure-list-row${r.id === this.selectedId ? " selected" : ""}`;
        const pick = listDoc.createElement("button");
        pick.type = "button";
        pick.className = "measure-list-item";
        pick.setAttribute("data-measure-id", r.id);
        pick.setAttribute("aria-pressed", r.id === this.selectedId ? "true" : "false");
        pick.innerHTML = iconSvg(r.type);
        const text = listDoc.createElement("span");
        text.className = "measure-list-text";
        const detail = d.lines.join(" · ");
        const named = detail ? tr("{tool}: {value}", { tool: TOOLS[r.type].label, value: detail }) : TOOLS[r.type].label;
        text.textContent = `${named}${note ? ` (${note})` : ""}`;
        pick.appendChild(text);
        li.appendChild(pick);
        if (r.readOnly) {
          list.appendChild(li);
          continue;
        }
        if (isClip && canBeOnAllFrames(r.type) && !r.extension) {
          const every = listDoc.createElement("button");
          every.type = "button";
          every.className = `measure-list-frames${r.allFrames ? " active" : ""}`;
          every.setAttribute("data-measure-frames", r.id);
          every.setAttribute("aria-pressed", r.allFrames ? "true" : "false");
          every.setAttribute("aria-label", tr("Show {tool} {value} on all frames", { tool: TOOLS[r.type].label, value: d.shown }));
          every.title = r.allFrames ? tr("On all frames. Press to show it on this frame only") : tr("Show on all frames");
          every.innerHTML = ALL_FRAMES_ICON;
          li.appendChild(every);
        }
        const del = listDoc.createElement("button");
        del.type = "button";
        del.className = "measure-list-delete";
        del.setAttribute("data-measure-delete", r.id);
        del.setAttribute("aria-label", tr("Delete {tool} {value}", { tool: TOOLS[r.type].label, value: d.shown }));
        del.title = tr("Delete");
        del.textContent = "×";
        li.appendChild(del);
        list.appendChild(li);
      }
      $("#measure-delete-all").prop("disabled", !records.some((r) => !r.readOnly)); // eslint-disable-line no-undef
    }

    // The measure panel's count section: on a slide, a button per class (its colour, name and count; pressed: the pane's
    // class), Rename... and Clear for the class in use. records: the slide's, or null (not a slide: the section is hidden).
    _paintCountPanel(records, doc) {
      const box = doc.getElementById("measure-count-panel");
      if (!box) return;
      box.hidden = !records;
      if (!records) return;
      const state = this.countState(records);
      const row = box.querySelector(".measure-count-classes");
      if (!row) return;
      while (row.firstChild) row.removeChild(row.firstChild);
      for (const c of state.classes) {
        const b = doc.createElement("button");
        b.type = "button";
        b.className = `btn btn-default btn-xs measure-count-class${c.current ? " active" : ""}`;
        b.setAttribute("data-count-class", String(c.index));
        b.setAttribute("aria-pressed", c.current ? "true" : "false");
        b.title = tr("Count points of {name}", { name: c.name });
        const dot = doc.createElement("span");
        dot.className = "measure-count-dot";
        dot.style.background = c.color;
        const text = doc.createElement("span");
        text.textContent = `${c.name}: ${c.n}`;
        b.append(dot, text);
        row.appendChild(b);
      }
      const current = state.classes[state.current];
      const rename = box.querySelector("[data-count-rename]");
      const clear = box.querySelector("[data-count-clear]");
      if (rename) rename.textContent = tr("Rename {name}…", { name: current.name });
      if (clear) {
        clear.textContent = tr("Clear {name}", { name: current.name });
        clear.disabled = !current.own;
      }
    }

    // ---- count points ----

    // The count points the pane's slide shows (everyone's), or null when it shows no slide.
    _slideCounts(records) {
      const ctx = this.ctx && this.ctx.mode === "slide" ? this.ctx : this.context();
      if (!ctx || ctx.mode !== "slide") return null;
      return (records || this.visibleRecords(ctx)).filter((r) => r.type === "count");
    }

    /**
     * The count of the pane's slide: {classes: [{index, name, color, n (everyone's points), own (the reader's points),
     * current}], current, total}, or null when the pane shows no slide. The HUD's count line, the pane menu and the panel.
     */
    countState(records) {
      const points = this._slideCounts(records);
      if (!points) return null;
      const current = classOf({ cls: this.countClass });
      const classes = Array.from({ length: COUNT_CLASSES }, (_, index) => {
        const of = points.filter((r) => classOf(r) === index);
        return { index, name: countClassName(index, points), color: COUNT_COLORS[index], n: of.length, own: of.filter((r) => !r.readOnly).length, current: index === current };
      });
      return { classes, current, total: points.length };
    }

    // The class new count points get, in this pane.
    setCountClass(cls) {
      const n = Number(cls);
      if (!Number.isInteger(n) || n < 0 || n >= COUNT_CLASSES) return false;
      this.countClass = n;
      this.render();
      const state = this.countState();
      if (state) this.announce(tr("Count class: {name}", { name: state.classes[n].name }));
      return true;
    }

    nextCountClass() {
      return this.setCountClass((classOf({ cls: this.countClass }) + 1) % COUNT_CLASSES);
    }

    // Names class `cls` (empty: its default name back): the reader's points of it on every slide of the study carry it.
    renameCountClass(cls, name) {
      const n = Number(cls);
      if (!Number.isInteger(n) || n < 0 || n >= COUNT_CLASSES) return false;
      const text = String(name == null ? "" : name).normalize("NFC").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").trim().slice(0, 64);
      classNames[n] = text;
      const store = this.store();
      const studyUid = this.ctx ? this.ctx.studyUid : this.c.studyEntry && this.c.studyEntry.studyInstanceUID;
      if (store) {
        for (const r of store.list({ studyUid })) {
          if (r.type === "count" && !r.readOnly && classOf(r) === n && (r.text || "") !== text) store.update(r.id, { text });
        }
      }
      this.render();
      return true;
    }

    // Asks for a name of class `cls` (the pane's when none) and renames it.
    promptRenameCountClass(cls) {
      const n = cls == null ? classOf({ cls: this.countClass }) : Number(cls);
      const state = this.countState();
      const was = state ? state.classes[n] : null;
      if (!was || typeof this.win.prompt !== "function") return false;
      const given = this.win.prompt(tr("A name for {name}:", { name: was.name }), countClassText(n, this._slideCounts() || []));
      if (given == null) return false;
      return this.renameCountClass(n, given);
    }

    // Deletes the reader's count points of class `cls` on the pane's slide (null: of every class). -> how many
    clearCount(cls) {
      const store = this.store();
      const points = this._slideCounts();
      if (!store || !points) return 0;
      const gone = points.filter((r) => !r.readOnly && (cls == null || classOf(r) === Number(cls)));
      gone.forEach((r) => store.remove(r.id));
      if (gone.length) this.announce(tn("{n} count point deleted", "{n} count points deleted", gone.length));
      return gone.length;
    }

    // A count point where the reader clicked, of the pane's class.
    _placeCount(ctx, img) {
      const store = this.store();
      if (!store || ctx.mode !== "slide") return;
      const record = this._newRecord(ctx, "count", [img]);
      record.cls = classOf({ cls: this.countClass });
      record.text = countClassText(record.cls, this._slideCounts() || []);
      const added = store.add(record);
      this.render();
      this.announce(describe(added).aria);
    }

    // Enter, a double-click: a polygon being drawn is closed (at least three vertices; fewer: it is dropped). true when one was.
    finishPolygon() {
      const p = this.pending;
      if (!p || p.tool !== "polygon") return false;
      const ctx = this.ctx || this.context();
      if (!ctx) return false;
      // A double-click's second press added its own vertex at the same place: vertices within 3 px of the one before go.
      const kept = [];
      for (const img of p.fixed) {
        const prev = kept[kept.length - 1];
        if (prev) {
          const [a, b] = [ctx.projection.toScreen(prev), ctx.projection.toScreen(img)];
          if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 3) continue;
        }
        kept.push(img);
      }
      if (kept.length < 3 || !p.record) {
        this.pending = null;
        this.render();
        return true;
      }
      p.record.points = kept.map(ctx.fromImage);
      if (ctx.mode !== "mpr") p.record.cal = this._calibrate(ctx, kept);
      this._commitPending(ctx);
      return true;
    }

    // ---- editing API (toolbar, keys, list) ----

    // What the pane shows: every cell's context in tile mode, else its one context (none: []).
    _shownContexts() {
      const tiles = this._tiles();
      if (tiles) return this.c.isImageSelectionActive() ? this._cellContexts(tiles) : [];
      const ctx = this.context();
      return ctx ? [ctx] : [];
    }

    // Delete key: only a selected measurement the pane is showing.
    deleteSelected() {
      const store = this.store();
      if (!store || !this.selectedId || !store.get(this.selectedId)) return false;
      const r = store.get(this.selectedId);
      if (r.readOnly || !this._shownContexts().some((ctx) => this._sameTarget(r, ctx))) return false;
      this.selectedId = null;
      store.remove(r.id);
      this.announce(tr("{tool} deleted", { tool: TOOLS[r.type].label }));
      return true;
    }

    deleteById(id) {
      const store = this.store();
      if (!store || !store.get(id) || store.get(id).readOnly) return false;
      if (this.selectedId === id) this.selectedId = null;
      const r = store.get(id);
      store.remove(id);
      this.announce(tr("{tool} deleted", { tool: TOOLS[r.type].label }));
      return true;
    }

    deleteAllVisible() {
      const store = this.store();
      const records = this._shownContexts().flatMap((ctx) => this.visibleRecords(ctx)).filter((r) => !r.readOnly);
      if (!store || !records.length) return 0;
      this.selectedId = null;
      records.forEach((r) => store.remove(r.id));
      this.announce(tn("{n} measurement deleted", "{n} measurements deleted", records.length));
      return records.length;
    }

    // A tool or image change: a half-drawn shape, a drag or an open text field is dropped (the selection stays).
    abortEdit() {
      const busy = this.isEditing;
      this._closeTextInput();
      this.pending = null;
      this.drag = null;
      if (busy) this.render();
    }

    // A second finger: a shape being drawn and a drag of one are dropped, as if they had not begun (an open text field
    // stays). true when it did something.
    dropUnfinished() {
      if (!this.pending && !this.drag) return false;
      this.pending = null;
      this.drag = null;
      this.render();
      return true;
    }

    // Escape: drops a half-drawn shape, else the selection. true when it did something.
    cancel() {
      if (this.textInput) {
        this._closeTextInput();
        return true;
      }
      if (this.pending || this.drag) {
        this.pending = null;
        this.drag = null;
        this.render();
        return true;
      }
      if (this.selectedId) {
        this.select(null);
        return true;
      }
      return false;
    }

    // ---- pointer ----

    _local(event) {
      const rect = DV.ownRect(this.area);
      const at = DV.ownPoint(event, this.doc);
      return [at.x - rect.left, at.y - rect.top];
    }

    // ---- marks on all frames ----

    // Whether a mark of `type` drawn now is on all frames: the reader has chosen it (allFrames), and the image has several. What is
    // drawn for an extension never is: it asked for a frame's.
    _drawsOnAllFrames(type, ctx = this.ctx) {
      const isExtensions = DV.viewerConfig && DV.viewerConfig.penFor && DV.viewerConfig.penFor(type);
      return !!this.allFrames && !isExtensions && canBeOnAllFrames(type) && !!ctx && ctx.mode === "2d" && ctx.frameCount > 1;
    }

    // Whether this press leaves a cine playing: what it draws, goes on with, or takes hold of is on every frame.
    _goesOnPlaying(tool, event) {
      if (this.textInput) return !!this.textInput.allFrames;
      if (this.pending) return !!(this.pending.record && this.pending.record.allFrames);
      const s = this._local(event);
      const hit = hitTest(this.groups, s[0], s[1], this.byFinger ? FINGER_HIT : undefined);
      const record = hit && this.store() ? this.store().get(hit.id) : null;
      if (record && !record.readOnly) return !!record.allFrames;
      return this._drawsOnAllFrames(tool, this.context());
    }

    // Whether the marks that are drawn from now on in this pane are on all frames.
    setAllFrames(on) {
      this.allFrames = !!on;
      this.render();
      this.announce(on ? tr("Arrows, texts and regions are drawn on all frames") : tr("Marks are drawn on one frame"));
    }

    // One of the reader's marks: on all frames, or on the one that is shown.
    toggleAllFrames(id) {
      const store = this.store();
      const r = store && store.get(id);
      const ctx = this.context();
      if (!r || r.readOnly || r.extension || !canBeOnAllFrames(r.type) || !ctx || !this._sameTarget(r, ctx)) return false;
      const place = r.allFrames ? { allFrames: false, frameIndex: ctx.frameIndex } : { allFrames: true };
      store.update(id, { ...place, geom: (r.geom || 0) + 1, stats: null, statsSig: null, statsState: null });
      this.render();
      return true;
    }

    // From ViewportController's mousedown: true when a measuring tool took the press.
    onMouseDown(event) {
      const tool = this.tool();
      if (!tool || event.button !== 0) return false;
      if (this.c.holdPlayedFrame && !this._goesOnPlaying(tool, event)) this.c.holdPlayedFrame();
      const tiles = this._tiles();
      let s = this._local(event);
      // Tile mode: the cell under the pointer, or for the next point of a drawing, the cell it started in.
      const continuing = !!(this.pending && !this.pending.freehand && !this.textInput);
      const cell = tiles ? (continuing ? this._editCell(tiles) : tiles.cellAt(s)) : null;
      const ctx = tiles && cell < 0 ? null : this.context({ cell });
      if (!ctx) {
        if (!tiles) return false;
        // A gap between tiles: the measuring tool still owns the press, it draws nothing (an open text field is placed,
        // as a press anywhere else places it).
        event.preventDefault();
        if (this.textInput) this._commitText();
        return true;
      }
      this.ctx = ctx;
      event.preventDefault();
      if (continuing) s = this._clampToCell(ctx, s);
      const img = ctx.projection.toImage(s);
      if (this.textInput) {
        this._commitText();
        return true;
      }
      if (this.pending && !this.pending.freehand) {
        this._fixPendingPoint(ctx, img, s);
        return true;
      }
      this._editTarget = tiles ? { sopUid: ctx.sopUid, frameIndex: ctx.frameIndex } : null;
      const hit = hitTest(tiles ? this.groups.filter((g) => g.cell === cell) : this.groups, s[0], s[1], this.byFinger ? FINGER_HIT : undefined);
      const store = this.store();
      // Counting, a click inside a region places a point there: only a count point itself is picked up (to move it).
      if (tool === "count" && hit && store && store.get(hit.id) && store.get(hit.id).type !== "count") {
        this.selectedId = null;
        this._placeCount(ctx, img);
        return true;
      }
      if (hit && store && store.get(hit.id) && !store.get(hit.id).readOnly) {
        const record = store.get(hit.id);
        this.selectedId = hit.id;
        this.drag = { id: hit.id, handle: hit.handle, start: img, orig: record.points.map(ctx.toImage), record: { ...record, points: record.points.slice() }, moved: false };
        this.render();
        return true;
      }
      this.selectedId = null;
      this.lastTool = tool;
      if (tool === "count") {
        this._placeCount(ctx, img);
        return true;
      }
      if (tool === "text") {
        this._openTextInput(ctx, s, img, null);
        return true;
      }
      if (tool === "freehand") {
        this.pending = { tool, freehand: true, imgPts: [img], lastScreen: s, record: this._newRecord(ctx, tool, [img]) };
        this.render();
        return true;
      }
      this.pending = { tool, fixed: [img], cursor: img, downScreen: s, record: null };
      this._refreshPending(ctx);
      this.render();
      return true;
    }

    _refreshPending(ctx) {
      const p = this.pending;
      const pts = p.tool === "cobb" && p.fixed.length === 2 ? p.fixed.slice() : p.fixed.concat([p.cursor]);
      if (!p.record) p.record = this._newRecord(ctx, p.tool, pts);
      p.record.points = pts.map(ctx.fromImage);
      if (ctx.mode !== "mpr") p.record.cal = this._calibrate(ctx, pts);
    }

    _fixPendingPoint(ctx, img, s) {
      const p = this.pending;
      p.fixed.push(img);
      p.cursor = img;
      p.downScreen = s;
      if (p.fixed.length >= TOOLS[p.tool].points) {
        this._commitPending(ctx);
        return;
      }
      this._refreshPending(ctx);
      this.render();
    }

    _handleMove(event) {
      if (!this.pending && !this.drag) return;
      const ctx = this.ctx || this.context();
      if (!ctx) return;
      const s = this._clampToCell(ctx, this._local(event));
      const img = ctx.projection.toImage(s);
      if (this.drag) {
        if (event.buttons === 0) {
          this._finishDrag(ctx);
          return;
        }
        const d = this.drag;
        const pts = d.handle >= 0 ? applyHandleEdit(d.record.type, d.orig, d.handle, img) : translatePoints(d.orig, img[0] - d.start[0], img[1] - d.start[1]);
        d.record.points = pts.map(ctx.fromImage);
        if (ctx.mode !== "mpr") d.record.cal = this._calibrate(ctx, pts);
        d.moved = true;
        this.render();
        return;
      }
      const p = this.pending;
      if (p.freehand) {
        if (event.buttons === 0) {
          this._commitPending(ctx);
          return;
        }
        if (Math.hypot(s[0] - p.lastScreen[0], s[1] - p.lastScreen[1]) < 3) return;
        p.lastScreen = s;
        p.imgPts.push(img);
        p.record.points = p.imgPts.map(ctx.fromImage);
        if (ctx.mode !== "mpr") p.record.cal = this._calibrate(ctx, p.imgPts);
        this.render();
        return;
      }
      p.cursor = img;
      this._refreshPending(ctx);
      this.render();
    }

    _handleUp(event) {
      const ctx = this.ctx || this.context();
      if (this.drag) {
        this._finishDrag(ctx);
        return;
      }
      const p = this.pending;
      if (!p || !ctx) return;
      if (p.freehand) {
        this._commitPending(ctx);
        return;
      }
      const s = this._clampToCell(ctx, this._local(event));
      if (Math.hypot(s[0] - p.downScreen[0], s[1] - p.downScreen[1]) >= MIN_DRAG_PX) this._fixPendingPoint(ctx, ctx.projection.toImage(s), s);
    }

    _finishDrag(ctx) {
      const d = this.drag;
      this.drag = null;
      const store = this.store();
      if (d && d.moved && store && store.get(d.id)) {
        const patch = { points: d.record.points, cal: d.record.cal, geom: (d.record.geom || 0) + 1, stats: null, statsSig: null, statsState: null };
        try {
          patch.view = this.c.getViewState({});
        } catch (err) {
          // keep the old view
        }
        if (d.record.space === "patient" && ctx && ctx.basis) {
          const b = ctx.basis;
          patch.plane = { origin: b.origin.slice(), rowDir: b.rowDir.slice(), colDir: b.colDir.slice(), normal: b.normal.slice(), spacingMm: b.mmPerPxCol };
        }
        const r = store.update(d.id, patch);
        this.render();
        if (r) this.announce(describe(r).aria);
        return;
      }
      this.render();
    }

    _commitPending(ctx) {
      const p = this.pending;
      this.pending = null;
      const store = this.store();
      if (!p || !store || !p.record) {
        this.render();
        return;
      }
      const record = p.record;
      if (p.freehand) {
        const pts = simplifyPath(p.imgPts);
        record.points = pts.map(ctx.fromImage);
        if (ctx.mode !== "mpr") record.cal = this._calibrate(ctx, pts);
      }
      // Degenerate shapes (a click without a size, a two-point freehand) are dropped.
      const imgPts = record.points.map(ctx.toImage);
      const screen = imgPts.map(ctx.projection.toScreen);
      const extent = screen.length ? (({ minX, minY, maxX, maxY }) => Math.max(maxX - minX, maxY - minY))(bounds(screen)) : 0;
      const roiTooSmall = isRoi(record.type) && (isPath(record.type) ? polygonArea(screen) < 9 : Math.min(...[0, 1].map((k) => Math.abs(screen[1][k] - screen[0][k]))) < 2);
      if (extent < 2 || roiTooSmall || (isPath(record.type) && imgPts.length < 3)) {
        this.render();
        return;
      }
      const added = store.add(record);
      this.selectedId = added.id;
      this.render();
      this.announce(describe(store.get(added.id) || added).aria);
    }

    // ---- text annotations ----

    _openTextInput(ctx, s, img, existingId) {
      this._closeTextInput();
      const input = this.doc.createElement("input");
      input.type = "text";
      input.className = "viewer-measure-text-input";
      input.maxLength = 64;
      input.setAttribute("aria-label", tr("Annotation text (Enter to place, Escape to cancel)"));
      input.placeholder = tr("Text…");
      input.style.left = `${Math.round(s[0])}px`;
      input.style.top = `${Math.round(s[1])}px`;
      const store = this.store();
      if (existingId && store && store.get(existingId)) input.value = store.get(existingId).text || "";
      input.addEventListener("mousedown", (e) => e.stopPropagation());
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          this._commitText();
        } else if (e.key === "Escape") {
          e.preventDefault();
          this._closeTextInput();
        }
      });
      input.addEventListener("blur", () => {
        if (this.textInput && this.textInput.input === input) this._commitText();
      });
      this.area.appendChild(input);
      const existing = existingId && store ? store.get(existingId) : null;
      const allFrames = existing ? !!existing.allFrames : this._drawsOnAllFrames("text", ctx);
      this.textInput = { input, img, existingId, ctx, allFrames };
      input.focus();
    }

    _closeTextInput() {
      const t = this.textInput;
      this.textInput = null;
      if (t && t.input.parentNode) t.input.parentNode.removeChild(t.input);
    }

    _commitText() {
      const t = this.textInput;
      if (!t) return;
      const text = t.input.value.normalize("NFC").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").trim().slice(0, 64);
      this._closeTextInput();
      const store = this.store();
      if (!store) return;
      if (t.existingId && store.get(t.existingId)) {
        if (text) store.update(t.existingId, { text });
        else store.remove(t.existingId);
        return;
      }
      if (!text) return;
      const record = this._newRecord(t.ctx, "text", [t.img]);
      record.allFrames = t.allFrames;
      record.text = text;
      const added = store.add(record);
      this.selectedId = added.id;
      this.render();
      this.announce(describe(added).aria);
    }

    _handleDblClick(event) {
      if (!this.tool() || !this.ctx) return;
      if (this.pending && this.pending.tool === "polygon") {
        event.preventDefault();
        this.finishPolygon();
        return;
      }
      const s = this._local(event);
      const tiles = this._tiles();
      const cell = tiles ? tiles.cellAt(s) : null;
      const ctx = tiles ? (cell >= 0 ? this.context({ cell }) : null) : this.ctx;
      if (!ctx) return;
      const hit = hitTest(tiles ? this.groups.filter((g) => g.cell === cell) : this.groups, s[0], s[1], this.byFinger ? FINGER_HIT : undefined);
      const store = this.store();
      const r = hit && store ? store.get(hit.id) : null;
      if (!r || r.type !== "text" || r.readOnly) return;
      event.preventDefault();
      if (tiles) this._editTarget = { sopUid: ctx.sopUid, frameIndex: ctx.frameIndex };
      this._openTextInput(ctx, ctx.projection.toScreen(r.points.map(ctx.toImage)[0]), null, r.id);
    }
  }
  // Every live overlay.
  MeasurementOverlay.instances = new Set();

  return {
    TOOLS,
    TOOL_NAMES,
    TOOL_KEYS,
    ROI_TYPES,
    COUNT_CLASSES,
    COUNT_COLORS,
    countClassName,
    countClassText,
    countsIn,
    countLines,
    isPath,
    newTrackingUid,
    STYLE,
    UNCALIBRATED,
    isRoi,
    canBeOnAllFrames,
    isMeasurable,
    resolveCalibration,
    isAtDetector,
    isSameCalibration,
    planeCoords,
    isSamePlane,
    measurePoints,
    distance,
    angleAt,
    cobbAngle,
    polygonArea,
    ellipsePolygon,
    computeValues,
    statisticsOf,
    shownValue,
    shownStatistics,
    formatLength,
    formatArea,
    formatAngle,
    describe,
    computeStats,
    roiContains,
    pointInPolygon,
    sampleImageRoi,
    outlinePoints,
    referencePoints,
    toReference,
    newMeasurementId,
    MeasurementStore,
    versionNote,
    versionCount,
    makeProjection,
    shapePolylines,
    handlePoints,
    applyHandleEdit,
    translatePoints,
    simplifyPath,
    buildDisplayList,
    hitTest,
    drawGroupsSvg,
    drawGroupsCanvas,
    iconSvg,
    MeasurementOverlay,
  };
});
