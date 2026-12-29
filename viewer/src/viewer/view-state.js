/**
 * View-state serialisation for a report's smart references.
 * Pure: no DOM, no viewer globals. ViewportController.getViewState/applyViewState and the report adapter
 * (a report adapter) call these; the node tests exercise them directly.
 *
 * `view` (part of the reference shape that a report keeps):
 *   { window: {center, width} | null, zoom, pan: [x, y], rotation: 0|90|180|270, flipH, flipV, invert,
 *     presentationState: "<GSPS SOP UID>" | null, layout: "<cols>x<rows>",
 *     mpr: {plane, basis: [row, col, normal], origin: [x, y, z], slabMm, projection, seriesUid, timePoint?: {sop, frame?}, vr?} | null }
 *   timePoint: of a series that holds several (time-browse.js), an image of the one that is shown; frame from 1, of an object of several.
 *   A 3D pane is plane "3d" (basis/origin = its camera) with
 *     vr: {preset, shading, spacingMm, crop?: [minX, minY, minZ, maxX, maxY, maxZ], clip?: {flip}, segments?: "only" | "off"}
 *   (crop in fractions along the volume's texel axes, clip = cut at the MPR plane of the series moved last).
 * Units, chosen so a view reproduces in a pane of another size:
 *   zoom  - multiple of the fit-to-pane scale (the viewer's own viewerImageState.zoom; 1 = fit);
 *   pan   - displayed-image pixels (the pane's CSS pan divided by the fit scale), so it scales with the pane;
 *   basis/origin - patient LPS millimetres (MprController's rowDir/colDir/origin), normal = row x col.
 *
 * Classic script (global `DVViewState`) in the browser, CommonJS under node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVViewState = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const UID = /^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*))*$/;
  const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
  const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
  const LAYOUT = /^[1-9]x[1-9]$/;
  const PLANES = ["axial", "coronal", "sagittal", "oblique", "3d"];
  const VR_SEGMENTS = ["only", "off"]; // "over", the usual, isn't kept
  const VR_PRESET = /^[a-z0-9][a-z0-9-]{0,31}$/;
  const PROJECTIONS = ["mip", "minip", "average"];
  const ZOOM_MIN = 0.001;
  const ZOOM_MAX = 1000;

  const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);
  // Fixed precision keeps the canonical form (and its hash) stable across float noise; -0 becomes 0.
  function round(v, digits) {
    const f = Math.pow(10, digits);
    const r = Math.round(v * f) / f;
    return r === 0 ? 0 : r;
  }
  const isUid = (v) => typeof v === "string" && v.length <= 64 && UID.test(v);
  const toInt = (v) => {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v.trim()) : v;
    return Number.isInteger(n) && n >= -2147483648 && n <= 2147483647 ? n : null;
  };

  function normalizeRotation(deg) {
    const r = ((Math.round(Number(deg) / 90) * 90) % 360 + 360) % 360;
    return Number.isFinite(r) ? r : 0;
  }

  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  function unit(a) {
    const n = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
    return n < 1e-9 ? a.slice() : [a[0] / n, a[1] / n, a[2] / n];
  }
  const vec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(isFiniteNumber);

  const timePointOf = (point) => (point && isUid(point.sop) ? { sop: point.sop, ...(Number.isInteger(point.frame) && point.frame > 0 ? { frame: point.frame } : {}) } : null);

  // MprController state -> view.mpr (null when MPR is not active / incomplete).
  function serializeMpr(state) {
    if (!state || !vec3(state.rowDir) || !vec3(state.colDir) || !vec3(state.origin)) return null;
    const row = unit(state.rowDir);
    const col = unit(state.colDir);
    const normal = unit(cross(row, col));
    const out = {
      plane: PLANES.includes(state.plane) ? state.plane : "oblique",
      basis: [row, col, normal].map((v) => v.map((x) => round(x, 6))),
      origin: state.origin.map((x) => round(x, 3)),
      slabMm: round(Math.max(0, Math.min(1000, Number(state.slabMm) || 0)), 3),
      projection: PROJECTIONS.includes(state.projection) ? state.projection : "mip",
    };
    if (isUid(state.seriesUid)) out.seriesUid = state.seriesUid;
    const timePoint = timePointOf(state.timePoint);
    if (timePoint) out.timePoint = timePoint;
    if (out.plane === "3d") {
      const vr = serializeVr(state.vr);
      if (!vr) return null;
      out.vr = vr;
    }
    return out;
  }

  // MprController.getVolumeState() -> view.mpr.vr, or null when it says nothing usable.
  function serializeVr(vr) {
    if (!vr || typeof vr !== "object") return null;
    if (typeof vr.preset !== "string" || !VR_PRESET.test(vr.preset)) return null;
    const out = { preset: vr.preset, shading: !!vr.shading };
    if (isFiniteNumber(vr.spacingMm) && vr.spacingMm > 0) out.spacingMm = round(Math.min(1000, vr.spacingMm), 4);
    const crop = vr.crop;
    if (crop && Array.isArray(crop.min) && Array.isArray(crop.max) && crop.min.length === 3 && crop.max.length === 3
      && crop.min.concat(crop.max).every(isFiniteNumber)) {
      out.crop = crop.min.concat(crop.max).map((v) => round(Math.max(0, Math.min(1, v)), 4));
    }
    if (vr.clip) out.clip = { flip: !!vr.clip.flip };
    if (VR_SEGMENTS.includes(vr.segments)) out.segments = vr.segments;
    return out;
  }

  // view.mpr.vr -> what MprController.applyVolumeState takes (crop as {min, max}), or null.
  function deserializeVr(vr) {
    if (!vr || typeof vr !== "object" || typeof vr.preset !== "string" || !VR_PRESET.test(vr.preset)) return null;
    const out = { preset: vr.preset, shading: vr.shading !== false };
    if (isFiniteNumber(vr.spacingMm) && vr.spacingMm > 0) out.spacingMm = vr.spacingMm;
    if (Array.isArray(vr.crop) && vr.crop.length === 6 && vr.crop.every(isFiniteNumber)) {
      out.crop = { min: vr.crop.slice(0, 3), max: vr.crop.slice(3, 6) };
    }
    out.clip = vr.clip && typeof vr.clip === "object" ? { flip: !!vr.clip.flip } : null;
    out.segments = VR_SEGMENTS.includes(vr.segments) ? vr.segments : "over";
    return out;
  }

  // view.mpr -> what MprController needs (rowDir/colDir re-orthonormalised; the stored normal is informational).
  function deserializeMpr(mpr) {
    if (!mpr || typeof mpr !== "object") return null;
    const plane = PLANES.includes(mpr.plane) ? mpr.plane : "axial";
    const basis = Array.isArray(mpr.basis) && mpr.basis.length >= 2 && vec3(mpr.basis[0]) && vec3(mpr.basis[1]) ? mpr.basis : null;
    let rowDir = null;
    let colDir = null;
    if (basis) {
      rowDir = unit(basis[0]);
      const normal = unit(cross(rowDir, unit(basis[1])));
      colDir = unit(cross(normal, rowDir));
    }
    return {
      plane,
      rowDir,
      colDir,
      origin: vec3(mpr.origin) ? mpr.origin.slice() : null,
      slabMm: Math.max(0, Math.min(50, Number(mpr.slabMm) || 0)),
      projection: PROJECTIONS.includes(mpr.projection) ? mpr.projection : "mip",
      seriesUid: isUid(mpr.seriesUid) ? mpr.seriesUid : null,
      timePoint: timePointOf(mpr.timePoint),
      vr: plane === "3d" ? deserializeVr(mpr.vr) : null,
    };
  }

  /**
   * Pane state -> view.
   *   imageState: {zoom, panX, panY, rotation, flipH, flipV, invert} (ViewportController.viewerImageState)
   *   fitScale:   the pane's fit-to-pane scale (getNativeZoomInfo().fitScale), 1 when unknown
   *   window:     {center, width} actually shown, or null (colour images, PDFs, nothing loaded)
   *   presentationState, layout, mpr (MprController state for serializeMpr, or null)
   */
  function serializeView({ imageState, fitScale, window, presentationState, layout, mpr } = {}) {
    const s = imageState || {};
    const fit = isFiniteNumber(fitScale) && fitScale > 0 ? fitScale : 1;
    const zoom = isFiniteNumber(s.zoom) && s.zoom > 0 ? s.zoom : 1;
    const view = {
      window: window && isFiniteNumber(window.center) && isFiniteNumber(window.width) && window.width >= 0
        ? { center: round(window.center, 3), width: round(window.width, 3) }
        : null,
      zoom: round(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zoom)), 4),
      pan: [round((Number(s.panX) || 0) / fit, 2), round((Number(s.panY) || 0) / fit, 2)],
      rotation: normalizeRotation(s.rotation || 0),
      flipH: !!s.flipH,
      flipV: !!s.flipV,
      invert: !!s.invert,
      presentationState: isUid(presentationState) ? presentationState : null,
      layout: typeof layout === "string" && LAYOUT.test(layout) ? layout : "1x1",
      mpr: mpr ? serializeMpr(mpr) : null,
    };
    return view;
  }

  // view -> {imageState, window, presentationState, layout, mpr} for a pane whose fit scale is `fitScale`.
  // Missing members fall back to the viewer's defaults, so a partial view (e.g. only a window) applies cleanly.
  function deserializeView(view, { fitScale } = {}) {
    const v = view && typeof view === "object" ? view : {};
    const fit = isFiniteNumber(fitScale) && fitScale > 0 ? fitScale : 1;
    const pan = Array.isArray(v.pan) && v.pan.length === 2 && v.pan.every(isFiniteNumber) ? v.pan : [0, 0];
    const zoom = isFiniteNumber(v.zoom) && v.zoom > 0 ? Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, v.zoom)) : 1;
    return {
      imageState: {
        zoom,
        panX: pan[0] * fit,
        panY: pan[1] * fit,
        // Only the four the viewer can show (a reference holds no other); anything else is no rotation.
        rotation: [0, 90, 180, 270].includes(v.rotation) ? v.rotation : 0,
        flipH: !!v.flipH,
        flipV: !!v.flipV,
        invert: !!v.invert,
      },
      window: v.window && isFiniteNumber(v.window.center) && isFiniteNumber(v.window.width) ? { center: v.window.center, width: v.window.width } : null,
      presentationState: isUid(v.presentationState) ? v.presentationState : null,
      layout: typeof v.layout === "string" && LAYOUT.test(v.layout) ? v.layout : null,
      mpr: v.mpr ? deserializeMpr(v.mpr) : null,
    };
  }

  // Do two windows differ visibly (more than half a unit, the viewer's own preset-matching tolerance)?
  function windowDiffers(a, b) {
    if (!a || !b) return !!a !== !!b;
    return Math.abs(a.center - b.center) >= 0.5 || Math.abs(a.width - b.width) >= 0.5;
  }

  let idCounter = 0;
  // A reference id that is unique within one page (the editor renumbers on insert when it needs to).
  function newRefId() {
    idCounter = (idCounter + 1) % 1679616;
    return `r${Date.now().toString(36)}${idCounter.toString(36)}`;
  }

  function labelFor(ref) {
    if (!ref) return "";
    if (ref.kind === "series" && ref.view && ref.view.mpr && ref.view.mpr.plane === "3d") {
      return `${ref.seriesNumber != null ? `series ${ref.seriesNumber} ` : ""}3D`;
    }
    if (ref.kind === "series" && ref.view && ref.view.mpr) {
      return `${ref.seriesNumber != null ? `series ${ref.seriesNumber} ` : ""}${ref.view.mpr.plane} MPR`;
    }
    const parts = [];
    if (ref.seriesNumber != null) parts.push(`series ${ref.seriesNumber}`);
    if (ref.kind !== "series") parts.push(ref.instanceNumber != null ? `image ${ref.instanceNumber}` : "image");
    if (ref.frame != null && ref.kind !== "series") parts.push(`frame ${ref.frame}`);
    return parts.join(" ") || "image";
  }

  /**
   * One smart reference from what a pane shows. Only members of the reference shape that a report keeps are
   * emitted; a value that is not valid there (a non-UID, a non-integer number) is dropped rather than sent.
   *   kind: "instance" | "frame" | "series" | "kos" | "snapshot" | ... (default: from frameCount/sop)
   *   frameIndex: 0-based (emitted 1-based as `frame`), frameCount: the instance's frames
   */
  function buildReference({ kind, id, label, studyUid, seriesUid, sopUid, sopClass, frameIndex, frameCount, seriesNumber, instanceNumber, view, snapshot, embed } = {}) {
    const ref = { kind: null, id: typeof id === "string" && ID.test(id) ? id : newRefId() };
    const multiFrame = Number(frameCount) > 1;
    ref.kind = kind || (isUid(sopUid) ? (multiFrame ? "frame" : "instance") : "series");
    if (isUid(studyUid)) ref.study = studyUid;
    if (isUid(seriesUid)) ref.series = seriesUid;
    if (isUid(sopUid) && ref.kind !== "series") ref.sop = sopUid;
    if (ref.sop && Number.isInteger(frameIndex) && frameIndex >= 0 && (multiFrame || ref.kind === "frame")) ref.frame = frameIndex + 1;
    if (ref.sop && isUid(sopClass)) ref.sopClass = sopClass;
    const sn = toInt(seriesNumber);
    if (sn != null) ref.seriesNumber = sn;
    const inum = toInt(instanceNumber);
    if (inum != null && ref.sop) ref.instanceNumber = inum;
    if (view) ref.view = view;
    if (snapshot) ref.snapshot = snapshot;
    if (typeof embed === "boolean") ref.embed = embed;
    ref.label = typeof label === "string" && label ? label.slice(0, 128) : labelFor(ref);
    return ref;
  }

  // `?ref=<reportId>:<refId>` (a page that opens the viewer at a reference). Accepts the raw
  // value, a search string ("?a=1&ref=..."), or URLSearchParams. -> {reportId, refId} | null
  function parseRefParam(input) {
    let raw = input;
    if (raw && typeof raw === "object" && typeof raw.get === "function") raw = raw.get("ref");
    else if (typeof raw === "string" && (raw.startsWith("?") || raw.includes("ref="))) {
      try {
        raw = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw).get("ref");
      } catch (err) {
        return null;
      }
    }
    if (typeof raw !== "string") return null;
    const i = raw.indexOf(":");
    if (i <= 0) return null;
    const reportId = raw.slice(0, i);
    const refId = raw.slice(i + 1);
    if (!OBJECT_ID.test(reportId) || !ID.test(refId)) return null;
    return { reportId: reportId.toLowerCase(), refId };
  }

  function formatRefParam(reportId, refId) {
    return `${reportId}:${refId}`;
  }

  // The reference `refId` in a report's canonical form (runs, list items, table cells, figures, addenda), or null.
  function findReference(canonical, refId) {
    let found = null;
    const visitRuns = (runs) => {
      if (!Array.isArray(runs) || found) return;
      for (const run of runs) if (run && run.ref && run.ref.id === refId) return void (found = run.ref);
    };
    const visitBlocks = (blocks) => {
      for (const b of Array.isArray(blocks) ? blocks : []) {
        if (found || !b) return;
        if (b.t === "p") visitRuns(b.runs);
        else if (b.t === "list") (b.items || []).forEach(visitRuns);
        else if (b.t === "table") (b.rows || []).forEach((row) => (row || []).forEach(visitRuns));
        else if (b.t === "fig" && b.ref && b.ref.id === refId) found = b.ref;
      }
    };
    for (const sec of (canonical && canonical.sections) || []) visitBlocks(sec && sec.blocks);
    for (const a of (canonical && canonical.addenda) || []) visitBlocks(a && a.blocks);
    return found;
  }

  // The PNG size for a pane of cssWidth x cssHeight at devicePixelRatio, capped at maxDim on the long side.
  function snapshotScale(cssWidth, cssHeight, devicePixelRatio, maxDim = 2048) {
    const dpr = isFiniteNumber(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
    const longSide = Math.max(1, Number(cssWidth) || 1, Number(cssHeight) || 1);
    return Math.min(dpr, maxDim / longSide);
  }

  return {
    serializeView,
    deserializeView,
    serializeMpr,
    deserializeMpr,
    windowDiffers,
    normalizeRotation,
    buildReference,
    labelFor,
    newRefId,
    parseRefParam,
    formatRefParam,
    findReference,
    snapshotScale,
  };
});
