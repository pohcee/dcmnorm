/**
 * pane-link-geometry.js - pure (no DOM mutation besides reading an SVG's current CTM, no
 * instance state) coordinate-conversion helpers for cross-pane linking: screen
 * click <-> patient (LPS mm) point, patient point <-> a pane's own displayed-plane pixel
 * coordinates, and plane/plane reference-line intersection.
 *
 * Reuses mpr-controller.js's vec3 helpers (mprDot/mprCross/mprSub/mprAdd/mprScale/mprNormalize)
 * and study-store.js's splitDicomMultiValue/getSeriesImageInstances - plain globals, safe to
 * reference since every call here happens well after all classic <script> tags have executed
 * (same assumption mpr-controller.js's own header comment already documents).
 *
 * Every pane - whether showing a plain 2D instance or an active MPR reformat - is described the
 * same way: a "pane basis" { origin, rowDir, colDir, normal, width, height, mmPerPxRow,
 * mmPerPxCol } in patient/LPS millimeters, letting the rest of this module (and
 * pane-link-controller.js) treat 2D and MPR panes uniformly.
 *
 * Pixel coordinates are continuous and count from the image's CORNER, as the overlays' viewBox and the
 * measurements' points do: (0,0) is the top-left corner of the first pixel, pixel i reaches from i to i + 1
 * and its centre is i + 0.5. `origin` is, for a 2D plane, the CENTRE of the first pixel (DICOM's
 * ImagePositionPatient), which is at (0.5, 0.5), and for an MPR plane the middle of the pane
 * (MprController's origin), at (width / 2, height / 2): plgOriginPixel. Voxel coordinates (pixel-probe.js
 * pxpVoxelFromPatientPoint, the shaders' texel positions) count from the first voxel's centre: voxel i's centre is i.
 *
 * Which pairs of panes may use that geometry at all (not across mammography views, or
 * other panes without a shared frame of reference) is plgPanesComparable, at the end. Across two
 * frames of reference (a prior study, a re-landmarked series) it is never the identity: only
 * a transform the frame graph knows (frame-registry.js) links them, and plgPanesComparable hands it
 * to the caller as `matrix` (source pane's frame -> target pane's frame), so every consumer converts
 * a point (frApplyPoint) or a basis (plgTransformBasis) at that one boundary.
 *
 * Enhanced multi-frame objects (one instance, N frames) keep their geometry per frame in the
 * functional groups: plgFrameGeometry reads it (per frame, else shared, else top level), the basis is
 * the displayed frame's, and nearest-by-position picks an instance AND a frame.
 */
(function (DV) {

// ---- Per-frame geometry ----

function plgFgItem(value, index = 0) {
  const list = Array.isArray(value) ? value : value && Array.isArray(value.Value) ? value.Value : null;
  const item = list && list[index];
  return item && typeof item === "object" ? item : null;
}

// { iop[6], ipp[3], spacing[2], thicknessMm } of one frame of an instance: an enhanced object's
// PerFrameFunctionalGroupsSequence[frame] (PlanePositionSequence, PlaneOrientationSequence,
// PixelMeasuresSequence), else its SharedFunctionalGroupsSequence, else the top-level attributes.
// Any member may be missing ([] / null): callers decide what they need.
function plgFrameGeometry(metadata, frameIndex = 0) {
  if (!metadata) return { iop: [], ipp: [], spacing: [], thicknessMm: null };
  const perFrame = plgFgItem(metadata.PerFrameFunctionalGroupsSequence, Math.max(0, frameIndex || 0));
  const shared = plgFgItem(metadata.SharedFunctionalGroupsSequence);
  const pick = (sequenceKey, key) => {
    for (const group of [perFrame, shared]) {
      const item = group && plgFgItem(group[sequenceKey]);
      const values = item ? DV.splitDicomMultiValue(item[key]) : [];
      if (values.length) return values;
    }
    return DV.splitDicomMultiValue(metadata[key]);
  };
  const thickness = pick("PixelMeasuresSequence", "SliceThickness");
  const between = pick("PixelMeasuresSequence", "SpacingBetweenSlices");
  return {
    iop: pick("PlaneOrientationSequence", "ImageOrientationPatient"),
    ipp: pick("PlanePositionSequence", "ImagePositionPatient"),
    spacing: pick("PixelMeasuresSequence", "PixelSpacing"),
    thicknessMm: Math.max(Number(thickness[0]) || 0, Number(between[0]) || 0) || null,
  };
}

// How many frames an instance's metadata says it has (1 for a plain image).
function plgFrameCount(metadata) {
  const n = Math.floor(Number(DV.splitDicomMultiValue(metadata && metadata.NumberOfFrames)[0]));
  return Number.isFinite(n) && n > 1 ? n : 1;
}

// A basis (pane-link-geometry's own shape) moved into another frame by `matrix` (source frame ->
// target frame): origin as a point, the directions by the rotation part. Identity/null -> as is.
function plgTransformBasis(basis, matrix) {
  if (!basis || !matrix || DV.frIsIdentity(matrix)) return basis;
  return {
    ...basis,
    origin: DV.frApplyPoint(matrix, basis.origin),
    rowDir: DV.frApplyDirection(matrix, basis.rowDir),
    colDir: DV.frApplyDirection(matrix, basis.colDir),
    normal: DV.frApplyDirection(matrix, basis.normal),
  };
}

// ---- Pane basis resolution ----

// Null if this pane has nothing displayed with resolvable 3D geometry (no series selected, a
// PDF/SR/KOS pane, a color/PALETTE-COLOR or non-tomographic instance missing IOP/IPP, etc).
function plgResolvePaneBasis(controller) {
  if (controller.mprController && controller.mprController.active) {
    const mpr = controller.mprController;
    // A 3D pane shows no plane: it takes no part in linking, the crosshair or the probe.
    if (mpr.currentView === "3d") return null;
    if (!mpr.origin || !mpr.rowDir || !mpr.colDir || !(mpr.spacingMm > 0)) return null;
    const viewport = controller.getViewportSize();
    return {
      mode: "mpr",
      origin: mpr.origin,
      rowDir: mpr.rowDir,
      colDir: mpr.colDir,
      normal: DV.mprNormalize(DV.mprCross(mpr.rowDir, mpr.colDir)),
      width: viewport.width,
      height: viewport.height,
      mmPerPxCol: mpr.spacingMm,
      mmPerPxRow: mpr.spacingMm,
      thicknessMm: Math.max(mpr.slabThicknessMm || 0, mpr.spacingMm),
    };
  }

  const selected = controller.getSelectedImageInstance ? controller.getSelectedImageInstance() : null;
  if (!selected) return null;
  const metadata = controller.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
  if (!metadata) return null;
  // The displayed frame of an enhanced multi-frame object, else the instance itself.
  const frameIndex = plgFrameCount(metadata) > 1 ? Math.max(0, Number(controller.selectedFrameIndex) || 0) : 0;
  const geometry = plgFrameGeometry(metadata, frameIndex);
  const iop = geometry.iop;
  const ipp = geometry.ipp;
  const spacing = geometry.spacing;
  const columns = Number(metadata.Columns);
  const rows = Number(metadata.Rows);
  if (iop.length < 6 || ipp.length < 3 || spacing.length < 2 || !(spacing[0] > 0) || !(spacing[1] > 0)
    || !(columns > 0) || !(rows > 0)) {
    return null;
  }
  const rowDir = DV.mprNormalize(iop.slice(0, 3));
  const colDir = DV.mprNormalize(iop.slice(3, 6));
  return {
    mode: "2d",
    origin: ipp,
    rowDir,
    colDir,
    normal: DV.mprNormalize(DV.mprCross(rowDir, colDir)),
    width: columns,
    height: rows,
    // DICOM PixelSpacing is [row spacing, column spacing] - row spacing is the step along colDir
    // (moving to the next row), column spacing is the step along rowDir (moving to the next
    // column) - see vcComputeOrientationLabels's own comment on the same rowDir/colDir convention.
    mmPerPxCol: spacing[1],
    mmPerPxRow: spacing[0],
    // How deep the displayed slice reaches (the stack's step when it is wider than a slice), for
    // whether a crosshair point lies on it (plgCrosshairMarkerForTarget).
    thicknessMm: geometry.thicknessMm,
    frameIndex,
  };
}

// ---- Patient point <-> pane-local pixel coordinates (viewBox units for that pane's overlay) ----

// Where a pane's basis.origin is, in its pixel coordinates (see the file's header).
function plgOriginPixel(basis) {
  return basis.mode === "mpr" ? { x: basis.width / 2, y: basis.height / 2 } : { x: 0.5, y: 0.5 };
}

function plgPatientPointFromPixel(basis, px, py) {
  const at = plgOriginPixel(basis);
  const u = (px - at.x) * basis.mmPerPxCol;
  const v = (py - at.y) * basis.mmPerPxRow;
  return DV.mprAdd(basis.origin, DV.mprAdd(DV.mprScale(basis.rowDir, u), DV.mprScale(basis.colDir, v)));
}

// Returns pixel coords plus depthMm (signed distance off this pane's own plane, along its
// normal) - callers use depthMm to decide whether a projected point is close enough to the
// currently displayed slice/plane to draw a marker there at all (see PaneLinkController).
function plgPixelFromPatientPoint(basis, patientPoint) {
  const offset = DV.mprSub(patientPoint, basis.origin);
  const u = DV.mprDot(offset, basis.rowDir);
  const v = DV.mprDot(offset, basis.colDir);
  const depthMm = DV.mprDot(offset, basis.normal);
  const at = plgOriginPixel(basis);
  return { px: at.x + u / basis.mmPerPxCol, py: at.y + v / basis.mmPerPxRow, depthMm };
}

// ---- Screen <-> pane-local pixel, via the pane's own <svg class="viewport-crosshair-overlay">
// ----
// The overlay SVG carries the SAME CSS transform (pan/zoom/rotate/flip) as .viewer-image (see
// ViewportController.applyViewerImageState) and a viewBox matching `basis`'s own width/height -
// getScreenCTM() then does all pan/zoom/rotate/flip inversion for us, correctly, for any angle,
// with no hand-rolled trig.

function plgSyncOverlayViewBox(controller, basis) {
  const svg = controller.$root.find(".viewport-crosshair-overlay")[0];
  if (!svg || !basis) return null;
  svg.setAttribute("viewBox", `0 0 ${basis.width} ${basis.height}`);
  return svg;
}

// Screen point -> this pane's own local pixel coordinates (viewBox units - see
// plgSyncOverlayViewBox), via the crosshair overlay SVG's current CTM: correctly inverts
// pan/zoom/rotate/flip for any angle, matching whatever CSS transform applyViewerImageState most
// recently applied, with no hand-rolled trig. Returns null if this pane has nothing displayed with
// resolvable geometry. Used both for cross-pane linking (screen click -> patient point, below) and
// for the pixel/voxel value probe (src/viewer/pixel-probe.js) which needs the local
// pixel itself, not a patient-space point.
function plgScreenPointToPixel(controller, clientX, clientY) {
  const basis = plgResolvePaneBasis(controller);
  const svg = plgSyncOverlayViewBox(controller, basis);
  if (!svg) return null;
  const ctm = svg.getScreenCTM();
  if (!ctm) return null;
  const pt = svg.createSVGPoint();
  pt.x = clientX;
  pt.y = clientY;
  const local = pt.matrixTransform(ctm.inverse());
  return { basis, px: local.x, py: local.y };
}

function plgScreenPointToPatient(controller, clientX, clientY) {
  const resolved = plgScreenPointToPixel(controller, clientX, clientY);
  if (!resolved) return null;
  return plgPatientPointFromPixel(resolved.basis, resolved.px, resolved.py);
}

// How much CSS pan (screen px, added directly to viewerImageState.panX/panY - translate() is the
// OUTERMOST function in applyViewerImageState's transform string, so it shifts the final on-
// screen position by exactly this delta regardless of the current zoom/rotation/flip) would move
// `patientPoint` to this pane's own viewport center - used for "linked pan/zoom" recentering.
function plgComputeRecenterPan(controller, patientPoint) {
  const basis = plgResolvePaneBasis(controller);
  const svg = plgSyncOverlayViewBox(controller, basis);
  if (!svg) return null;
  const ctm = svg.getScreenCTM();
  if (!ctm) return null;
  const pixel = plgPixelFromPatientPoint(basis, patientPoint);
  const pt = svg.createSVGPoint();
  pt.x = pixel.px;
  pt.y = pixel.py;
  const currentScreen = pt.matrixTransform(ctm);
  const areaRect = DV.ownRect(controller.$root.find(".viewport-area")[0]);
  const current = DV.ownPoint({ clientX: currentScreen.x, clientY: currentScreen.y }, svg.ownerDocument);
  const centerX = areaRect.left + areaRect.width / 2;
  const centerY = areaRect.top + areaRect.height / 2;
  return {
    panX: controller.viewerImageState.panX + (centerX - current.x),
    panY: controller.viewerImageState.panY + (centerY - current.y),
  };
}

// ---- Nearest slice in a (possibly non-MPR-active) 2D stack, by anatomic position ----

// Which image instance in controller's CURRENTLY selected series sits closest, along the
// series' own slice-stacking normal, to `patientPoint` - used by linked "scroll" to pick a
// target instance without requiring MPR to be active on that pane. Prefers
// MprController.checkGeometry's whole-stack-validated rowDir/colDir/normal (exactly what MPR
// itself uses) when the series qualifies (consistent parallel geometry); falls back to each
// instance's own individual orientation otherwise, which also correctly handles a single 2D
// image (CR/DX/US frame) with no "stack" to speak of at all.
function plgNearestInstanceByPosition(controller, patientPoint) {
  if (!controller.selectedSeries) return null;
  const images = DV.getSeriesImageInstances(controller.selectedSeries);
  if (images.length === 0) return null;

  const geometry = images.length > 1 && controller.mprController ? controller.mprController.checkGeometry(controller.selectedSeries) : null;
  const sharedNormal = geometry ? DV.mprNormalize(DV.mprCross(geometry.rowDir, geometry.colDir)) : null;

  // Every candidate slice: each image instance, and each frame of an enhanced multi-frame one.
  let bestIndex = -1;
  let bestFrame = 0;
  let bestDistanceMm = Infinity;
  let normalUsed = null;
  const depths = [];
  images.forEach((image, index) => {
    const metadata = controller.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID);
    if (!metadata) return;
    const frames = plgFrameCount(metadata);
    for (let frame = 0; frame < frames; frame++) {
      const g = plgFrameGeometry(metadata, frame);
      if (g.ipp.length < 3) continue;
      let normal = sharedNormal;
      if (!normal) {
        if (g.iop.length < 6) continue;
        normal = DV.mprNormalize(DV.mprCross(g.iop.slice(0, 3), g.iop.slice(3, 6)));
      }
      if (!normalUsed) normalUsed = normal;
      const signed = DV.mprDot(DV.mprSub(patientPoint, g.ipp), normal);
      depths.push(DV.mprDot(g.ipp, normalUsed));
      const distanceMm = Math.abs(signed);
      if (distanceMm < bestDistanceMm) {
        bestDistanceMm = distanceMm;
        bestIndex = index;
        bestFrame = frame;
      }
    }
  });

  if (bestIndex < 0) return null;
  // Outside the stack by more than one slice step (a registered prior that does not cover the
  // point): the caller leaves the pane where it is instead of pinning it to the end slice.
  let outside = false;
  if (depths.length > 1 && normalUsed) {
    depths.sort((x, y) => x - y);
    const step = (depths[depths.length - 1] - depths[0]) / (depths.length - 1);
    const at = DV.mprDot(patientPoint, normalUsed);
    outside = at < depths[0] - Math.max(step, 0.5) - 1e-6 || at > depths[depths.length - 1] + Math.max(step, 0.5) + 1e-6;
  }
  return {
    imageIndex: bestIndex,
    frameIndex: bestFrame,
    sopInstanceUID: images[bestIndex].sopInstanceUID,
    distanceMm: bestDistanceMm,
    outside,
  };
}

// ---- Plane/plane reference-line intersection (patient space) ----

// Standard two-plane intersection: writes the line's point as a combination of the two unit
// normals (a*n1 + b*n2), solved from dot(n1,P)=d1, dot(n2,P)=d2. Returns null when the planes are
// close enough to parallel that the intersection is numerically unstable (no useful reference
// line exists - callers fall back to a point marker instead).
function plgPlaneIntersectionLine(basisA, basisB) {
  const n1 = basisA.normal;
  const n2 = basisB.normal;
  const k = DV.mprDot(n1, n2);
  const denom = 1 - k * k;
  if (Math.abs(denom) < 1e-6) return null;
  const d1 = DV.mprDot(n1, basisA.origin);
  const d2 = DV.mprDot(n2, basisB.origin);
  const a = (d1 - k * d2) / denom;
  const b = (d2 - k * d1) / denom;
  const point = DV.mprAdd(DV.mprScale(n1, a), DV.mprScale(n2, b));
  const direction = DV.mprNormalize(DV.mprCross(n1, n2));
  return { point, direction };
}

// Liang-Barsky segment-vs-axis-aligned-rect clip, in pane-local pixel (viewBox) units. Returns
// null if the (infinite, pre-clipped-to-a-very-long-segment) line never crosses the rect.
function plgClipSegmentToRect(x1, y1, x2, y2, width, height) {
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const checks = [[-dx, x1], [dx, width - x1], [-dy, y1], [dy, height - y1]];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  return { x1: x1 + t0 * dx, y1: y1 + t0 * dy, x2: x1 + t1 * dx, y2: y1 + t1 * dy };
}

const PLG_FAR_MM = 100000; // comfortably larger than any real patient/volume extent

// What to draw in the TARGET pane to reference the SOURCE pane's current plane/position: a
// clipped reference LINE (in target-pane-local pixel/viewBox units) when the two planes are
// meaningfully non-parallel, else a single point marker (parallel planes have no unique
// intersection line - e.g. two panes on the same series/orientation, or two plain 2D stacks).
function plgComputeReferenceGeometryForTarget(sourceBasis, targetBasis) {
  if (!sourceBasis || !targetBasis) return null;
  const alignment = Math.abs(DV.mprDot(sourceBasis.normal, targetBasis.normal));
  if (alignment > 0.999) {
    const centerPatientPoint = sourceBasis.mode === "mpr"
      ? sourceBasis.origin
      : plgPatientPointFromPixel(sourceBasis, sourceBasis.width / 2, sourceBasis.height / 2);
    const projected = plgPixelFromPatientPoint(targetBasis, centerPatientPoint);
    return { type: "point", px: projected.px, py: projected.py, depthMm: projected.depthMm };
  }

  const line = plgPlaneIntersectionLine(sourceBasis, targetBasis);
  if (!line) return null;
  const p1 = DV.mprAdd(line.point, DV.mprScale(line.direction, -PLG_FAR_MM));
  const p2 = DV.mprAdd(line.point, DV.mprScale(line.direction, PLG_FAR_MM));
  const px1 = plgPixelFromPatientPoint(targetBasis, p1);
  const px2 = plgPixelFromPatientPoint(targetBasis, p2);
  const clipped = plgClipSegmentToRect(px1.px, px1.py, px2.px, px2.py, targetBasis.width, targetBasis.height);
  if (!clipped) return null;
  return { type: "line", x1: clipped.x1, y1: clipped.y1, x2: clipped.x2, y2: clipped.y2 };
}

// ---- Which panes may be linked by patient-space position ----

// Patient-space geometry (reference lines, rings, the crosshair point, position-based scroll and
// pan recentering) only means "the same anatomy" between panes that share a coordinate system:
// the same FrameOfReferenceUID (or series), or two frames the frame graph has a transform between
// (a registration - DICOM REG, stored, manual, rigid, captured or the automatic estimate).
// Raw scanner coordinates of two different frames are NOT comparable (table position, landmark and
// patient positioning differ), so a current-vs-prior pair without a transform links by relative
// stack position and draws nothing until it is registered, unless the reader chose "Use scanner
// coordinates" (registry.useScannerCoordinates: the old identity, as an explicit option). A
// mammogram or breast tomosynthesis (DBT) view is its own compression in its own frame, so L vs R
// or CC vs MLO computes a plane that points at nothing - those panes, and any other pair without
// a shared frame, link scroll by relative stack position ("fraction") and draw nothing.
const PLG_CROSS_SECTIONAL_MODALITIES = new Set(["CT", "MR", "PT"]);
const PLG_BREAST_SOP_CLASSES = new Set([
  "1.2.840.10008.5.1.4.1.1.1.2", // Digital Mammography X-Ray (For Presentation)
  "1.2.840.10008.5.1.4.1.1.1.2.1", // Digital Mammography X-Ray (For Processing)
  "1.2.840.10008.5.1.4.1.1.13.1.3", // Breast Tomosynthesis
  "1.2.840.10008.5.1.4.1.1.13.1.4", // Breast Projection X-Ray (For Presentation)
  "1.2.840.10008.5.1.4.1.1.13.1.5", // Breast Projection X-Ray (For Processing)
]);

function plgText(value) {
  if (Array.isArray(value)) return value.length > 0 ? plgText(value[0]) : "";
  if (value != null && typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, "Value")) return plgText(value.Value);
    return "";
  }
  return value == null ? "" : String(value).trim();
}

function plgFirstItem(sequence) {
  return Array.isArray(sequence) && sequence.length > 0 && sequence[0] && typeof sequence[0] === "object" ? sequence[0] : null;
}

// The inputs plgPanesComparable needs, from what the pane shows: its selected image's metadata
// (laterality and view at the instance level first - a series-level value is one representative
// file's - then an enhanced object's FrameAnatomySequence / ViewCodeSequence), its study and
// series. Null when the pane shows no image.
function plgPaneLinkDescriptor(controller) {
  if (!controller || !controller.selectedSeries || !controller.studyEntry) return null;
  const selected = controller.getSelectedImageInstance ? controller.getSelectedImageInstance() : null;
  if (!selected) return null;
  const metadata = controller.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID) || {};
  const study = controller.studyEntry.metadata || {};
  const shared = plgFirstItem(metadata.SharedFunctionalGroupsSequence);
  const perFrame = plgFirstItem(metadata.PerFrameFunctionalGroupsSequence);
  const frameAnatomy = plgFirstItem(shared && shared.FrameAnatomySequence) || plgFirstItem(perFrame && perFrame.FrameAnatomySequence);
  const viewCode = plgFirstItem(metadata.ViewCodeSequence);
  const imageType = (Array.isArray(metadata.ImageType) ? metadata.ImageType.join("\\") : plgText(metadata.ImageType)).toUpperCase();
  const description = plgText(metadata.SeriesDescription) || plgText(controller.selectedSeries.seriesDescription || controller.selectedSeries.description);
  const descriptor = {
    frameOfReferenceUID: plgText(metadata.FrameOfReferenceUID) || null,
    studyInstanceUID: plgText(controller.studyEntry.studyInstanceUID) || plgText(metadata.StudyInstanceUID) || null,
    seriesInstanceUID: plgText(selected.seriesInstanceUID) || plgText(metadata.SeriesInstanceUID) || null,
    patientId: plgText(metadata.PatientID) || plgText(study.PatientID) || null,
    modality: (plgText(metadata.Modality) || plgText(controller.selectedSeries.modality)).toUpperCase() || null,
    sopClassUID: plgText(metadata.SOPClassUID) || null,
    laterality: (plgText(metadata.ImageLaterality) || plgText(metadata.Laterality)
      || plgText(frameAnatomy && frameAnatomy.FrameLaterality)).toUpperCase() || null,
    viewPosition: (plgText(metadata.ViewPosition) || (viewCode ? `code:${plgText(viewCode.CodeValue)}` : "")).toUpperCase() || null,
    // A scout/localizer: a projection with no depth, never a linked scroll source nor a registration input.
    isScout: imageType.split("\\").includes("LOCALIZER") || PLG_LOCALIZER_DESCRIPTION.test(description),
  };
  descriptor.isBreast = plgIsBreastImage(descriptor);
  return descriptor;
}

// Right, left and both, as SNOMED codes of a modifier of the anatomic region.
const PLG_SIDE_CODES = { "G-A100": "R", 24028007: "R", "G-A101": "L", 7771000: "L", "G-A102": "B", 51440002: "B" };
const PLG_LIMB = /\b(shoulder|humerus|arm|forearm|elbow|wrist|hand|finger|thumb|hip|femur|thigh|knee|leg|calf|ankle|foot|heel|toe)\b/i;

function plgSideInText(value) {
  const text = plgText(value);
  if (!PLG_LIMB.test(text)) return "";
  return `${/\bleft\b/i.test(text) ? "L" : ""}${/\bright\b/i.test(text) ? "R" : ""}`;
}

// Body parts in the midline, as BodyPartExamined and the anatomic region name them: the whole text has to be one.
const PLG_MIDLINE = /^(head|brain|skull|neck|head ?(and )?neck|((cervical|thoracic|lumbar|sacral|lumbosacral|cervicothoracic|thoracolumbar|[ctls]|ct|tl|ls|cerv) ?)?spine|spinal column|vertebral column)$/i;
// Body parts that come in twos and are scanned one at a time, as a description, BodyPartExamined or the anatomic region (DICOM
// PS3.16 CID 4031 and Annex L) name them. Not those that a scan of the whole trunk names, where both are in the field: lung,
// kidney, adrenal, ureter, ovary, rib, carotid.
const PLG_PAIRED = new RegExp(`\\b(${[
  "breasts?", "axillae?", "shoulders?", "rotator cuffs?", "clavicles?", "scapulae?", "(acromio|sterno)clavicular( ?joints?)?", "[as]c ?joints?", "brachial plexus",
  "humerus", "humeri", "((upper|lower) ?|[ul])(arm|leg|extremity|extremities|limb)s?", "extremity", "extremities", "limbs?", "arms?", "elbows?", "olecranon", "forearms?", "radius( ?ulna)?", "ulna",
  "wrists?", "hands?", "carpus", "carpals?", "carpal tunnels?", "scaphoid", "metacarp(us|als?)", "fingers?", "thumbs?",
  "si ?joints?", "sacro ?iliac( ?joints?)?", "ilium", "acetabul(um|a)", "hemipelvis", "buttocks?", "groins?", "hips?", "femurs?", "femora", "femoral", "thighs?", "knees?", "patellae?", "popliteal( fossae?)?",
  "legs?", "tibiae?", "fibulae?", "calf", "calves", "achilles", "ankles?", "feet", "foot", "heels?", "calcane(us|i)", "talus", "tars(us|als?)", "metatars(us|als?)", "toes?",
  "ears?", "temporal ?bones?", "petrous( ?bones?)?", "mastoids?( ?bones?)?", "(internal |external )?auditory ?canals?", "iacs?", "eyes?", "eyelids?", "orbits?", "orbital", "optic ?(canal|nerve)s?", "lacrimal",
  "tmjs?", "tm ?joints?", "temporo ?mandibular( ?joints?)?", "jaw joints?", "zygoma", "parotids?", "submandibular( ?glands?)?",
].join("|")})\\b`, "i");

// What the headers of one image name: its functional groups' frames, the anatomic regions, the body part.
function plgAnatomyOf(image) {
  const groups = [...(image.SharedFunctionalGroupsSequence || []), ...(image.PerFrameFunctionalGroupsSequence || [])];
  const frames = groups.flatMap((group) => (group && group.FrameAnatomySequence) || []);
  const regions = [image, ...frames].flatMap((item) => item.AnatomicRegionSequence || []);
  const named = [image.BodyPartExamined, ...regions.map((region) => region.CodeMeaning)].map(plgText).filter(Boolean);
  return { frames, regions, named };
}

// Every side that the headers of one image state, as they write it: in the laterality, or in what names the body part.
function plgStatedOf(image) {
  const { frames, regions, named } = plgAnatomyOf(image);
  return [
    image.ImageLaterality,
    image.Laterality,
    ...frames.map((frame) => frame.FrameLaterality),
    ...regions.flatMap((region) => region.AnatomicRegionModifierSequence || []).map((code) => PLG_SIDE_CODES[plgText(code.CodeValue)]),
    ...named.map(plgSideInText),
  ].map((value) => plgText(value).toUpperCase()).filter(Boolean);
}

// The side of the body that the headers of a series' images state: "L" or "R", or null when one of them states none, both
// or an unpaired part, or when they differ.
function plgStatedSide(images) {
  const sides = new Set();
  for (const image of images) {
    const stated = plgStatedOf(image);
    if (!stated.length) return null;
    stated.forEach((side) => sides.add(side));
  }
  const [side] = sides;
  return sides.size === 1 && (side === "L" || side === "R") ? side : null;
}

// What the files of one series say of the side of the body that it shows, for plgSideRelation. texts: the series' description,
// the study's.
function plgSidesOf({ images, texts }) {
  const anatomy = images.map((image) => plgAnatomyOf(image).named);
  const described = texts.map((text) => plgText(text).replace(/[_^-]+/g, " "));
  // A lone L in a header is a lumbar spine.
  const headers = [...new Set(anatomy.flat())].join(" ").replace(/[_^-]+/g, " ").replace(/\b[lr]\b/gi, " ");
  const all = [...described, headers].join(" ");
  const paired = PLG_PAIRED.test(all);
  const says = (text) => [[/\b(left|lt|l)\b/i, "L"], [/\b(right|rt|r)\b/i, "R"]].filter(([word]) => word.test(text)).map(([, side]) => side);
  // The series' own description before the study's, which may name both.
  const sides = paired ? [...described, headers].map(says).find((found) => found.length) || [] : [];
  const stated = plgStatedSide(images);
  // One image that names a side, in whatever way, isn't of the midline.
  const oneSided = /\b(left|right|lt|rt)\b/i.test(all) || images.some((image) => plgStatedOf(image).some((side) => /^(L|R|LT|RT|LEFT|RIGHT|LR|RL)$/.test(side)));
  const inMidline = (names) => names.length > 0 && names.every((name) => PLG_MIDLINE.test(name.replace(/[\s_-]+/g, " ")));
  return {
    stated,
    claims: [...new Set([...(stated ? [stated] : []), ...(sides.length === 1 ? sides : [])])],
    midline: !paired && !oneSided && anatomy.length > 0 && anatomy.every(inMidline),
  };
}

// What two series' files (plgSidesOf) say together:
//   "other"    they state different sides,
//   "same"     the headers of both state the same one,
//   "midline"  the headers of every image of both name a part in the midline (head, neck, spine), and nothing else,
//   null       none of these.
// Somebody typed a description: a side word in it can make "other" of a pair, and takes "same" away where it says something
// else. "midline" goes with any word or code for left or right, and with a part that comes in twos. It never makes "same" or "midline".
function plgSideRelation(a, b) {
  if (a.claims.length && b.claims.length && !a.claims.some((side) => b.claims.includes(side))) return "other";
  if (a.stated && a.stated === b.stated && a.claims.length === 1 && b.claims.length === 1) return "same";
  return a.midline && b.midline ? "midline" : null;
}

const PLG_LOCALIZER_DESCRIPTION = /(?<![a-z])(scout|topogram|localizer|localiser|locator|surview|scanogram)s?(?![a-z])/i;

function plgIsBreastImage(descriptor) {
  return descriptor.modality === "MG" || PLG_BREAST_SOP_CLASSES.has(descriptor.sopClassUID || "");
}

// -> { mode, reason, matrix?, edges? }: "position" (patient-space geometry is shared: draw reference
// geometry and link scroll/pan by position), "fraction" (no shared frame: link scroll by relative
// stack position, draw nothing) or "none" (one side shows no image). `reason` names the rule that
// decided, for tests and debugging. A "position" pair always carries `matrix` (a's frame -> b's,
// identity within one frame); "registered" ones also the frame graph's `edges` (what the HUD shows).
// "unregistered" (fraction) is a pair the registration can link: frRegistrable, no transform yet.
// `registry` (a FrameRegistry) is optional: without one, no two frames are linked.
function plgPanesComparable(a, b, registry = null) {
  if (!a || !b) return { mode: "none", reason: "no-image" };
  const identity = DV.frIdentity();
  const sameFrame = !!(a.frameOfReferenceUID && a.frameOfReferenceUID === b.frameOfReferenceUID);
  if (plgIsBreastImage(a) || plgIsBreastImage(b)) {
    if (a.laterality && b.laterality && a.laterality !== b.laterality) return { mode: "fraction", reason: "laterality" };
    if (a.viewPosition && b.viewPosition && a.viewPosition !== b.viewPosition) return { mode: "fraction", reason: "view" };
    if (sameFrame) return { mode: "position", reason: "frame-of-reference", matrix: identity };
    if (a.seriesInstanceUID && a.seriesInstanceUID === b.seriesInstanceUID) return { mode: "position", reason: "same-series", matrix: identity };
    // A prior mammogram is a new compression: no patient-space registration across studies.
    return { mode: "fraction", reason: "breast-frame" };
  }
  if (sameFrame) return { mode: "position", reason: "frame-of-reference", matrix: identity };
  // A series is always in one frame, whether or not it says so.
  if (a.seriesInstanceUID && a.seriesInstanceUID === b.seriesInstanceUID) return { mode: "position", reason: "same-series", matrix: identity };
  if (a.patientId && b.patientId && a.patientId !== b.patientId) return { mode: "fraction", reason: "patient" };
  const differentStudy = !!(a.studyInstanceUID && b.studyInstanceUID && a.studyInstanceUID !== b.studyInstanceUID);
  const registrable = PLG_CROSS_SECTIONAL_MODALITIES.has(a.modality) && PLG_CROSS_SECTIONAL_MODALITIES.has(b.modality)
    && !!DV.frFrameKey(a) && !!DV.frFrameKey(b);
  if (registrable && registry) {
    // The reader's explicit choice: raw scanner coordinates across studies, as before .
    if (registry.useScannerCoordinates && differentStudy) return { mode: "position", reason: "scanner", matrix: identity };
    const found = registry.transform(DV.frFrameKey(a), DV.frFrameKey(b));
    if (found) return { mode: "position", reason: "registered", matrix: found.matrix, edges: found.edges };
  }
  if (registrable && (differentStudy || DV.frRegistrable(a, b))) return { mode: "fraction", reason: "unregistered" };
  if (differentStudy) return { mode: "fraction", reason: "modality" };
  return { mode: "fraction", reason: "frame-of-reference" };
}

// ---- The crosshair point ----

// `patientPoint` moved along this pane's normal onto its displayed plane: the in-plane position is
// kept, the depth becomes this pane's - what scrolling a pane does to the crosshair point.
function plgProjectPointOntoPlane(basis, patientPoint) {
  const depthMm = DV.mprDot(DV.mprSub(patientPoint, basis.origin), basis.normal);
  return DV.mprSub(patientPoint, DV.mprScale(basis.normal, depthMm));
}

// The crosshair marker for `patientPoint` in a pane (pane-local pixel/viewBox units). `onPlane`
// says the point lies within this pane's displayed slice (half its thickness, at least 0.5 mm, so
// the nearest slice of a stack counts) - off-plane markers are drawn faded.
function plgCrosshairMarkerForTarget(patientPoint, targetBasis) {
  if (!patientPoint || !targetBasis) return null;
  const projected = plgPixelFromPatientPoint(targetBasis, patientPoint);
  const toleranceMm = Math.max(0.5, (targetBasis.thicknessMm || 1) / 2 + 0.01);
  return {
    type: "crosshair",
    px: projected.px,
    py: projected.py,
    depthMm: projected.depthMm,
    onPlane: Math.abs(projected.depthMm) <= toleranceMm,
  };
}

// Node (test/fusion.test.js, through fusion.js's drop rules): the per-frame geometry readers. study-store.js's
// splitDicomMultiValue is a browser global they call.
if (typeof module !== "undefined" && module.exports) {
  if (typeof DV.splitDicomMultiValue !== "function") DV.splitDicomMultiValue = require("./study-store.js").splitDicomMultiValue;
  module.exports = { plgFgItem, plgFrameGeometry, plgFrameCount, plgSideRelation, plgSidesOf, plgStatedSide, plgText };
}

// What other files use.
Object.assign(DV, { plgFgItem, plgFrameGeometry, plgFrameCount, plgTransformBasis, plgResolvePaneBasis,
  plgPatientPointFromPixel, plgPixelFromPatientPoint, plgSyncOverlayViewBox, plgScreenPointToPixel,
  plgScreenPointToPatient,
  plgComputeRecenterPan, plgNearestInstanceByPosition, plgComputeReferenceGeometryForTarget, plgText,
  plgPaneLinkDescriptor, plgPanesComparable, plgProjectPointOntoPlane, plgCrosshairMarkerForTarget, plgSideRelation, plgSidesOf, plgStatedSide });
})((globalThis.DV = globalThis.DV || {}));
