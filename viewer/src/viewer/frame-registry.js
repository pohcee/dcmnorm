/**
 * frame-registry.js - the frame graph (story "current/prior registration"): 4x4 transforms between DICOM frames
 * of reference, so every linked consumer (scroll by position, reference lines, crosshair, zoom/pan recentre, MPR depth
 * and "Match plane", later fusion) converts a patient-space point or plane from one pane's frame into another's at
 * one place (pane-link-controller.js, through plgPanesComparable's `matrix`). Pure: no DOM, no requests.
 *
 * Conventions (the DICOM Spatial Registration convention, and dcmnorm's):
 *   - a matrix is 16 numbers, ROW-major, mapping patient LPS mm in frame A to patient LPS mm in frame B:
 *     p_B = M * [x, y, z, 1];
 *   - an edge is stored as {moving, fixed, matrix: moving -> fixed}; transform(from, to) composes edges (a path of at
 *     most FR_MAX_HOPS) and inverts them as needed;
 *   - a frame key is the FrameOfReferenceUID, or `series:<SeriesInstanceUID>` when a series carries none (a series is
 *     always one frame). Two panes in one frame need no edge: identity.
 *
 * Edge sources, strongest first (FR_SOURCE_RANK): a DICOM REG object in the study ("dicom-reg"), a reader's manual
 * adjustment ("manual"), an accepted rigid 6-DOF result ("rigid", dcmnorm on render-server), an explicit capture
 * ("captured": the panes' positions taken as corresponding), the automatic estimate ("auto"). setEdge never lets a
 * weaker source replace a stronger one unless forced (an explicit reader action). Where an edge came from and who made it
 * is kept on the edge (`stored`, `meta`) for the pane HUD.
 *
 * Plain globals (classic script, like pane-link-geometry.js), module.exports under node for tests.
 */
(function (DV) {

const FR_SOURCE_RANK = Object.freeze({ "dicom-reg": 60, manual: 50, rigid: 40, captured: 30, auto: 20 });
const FR_MAX_HOPS = 4;
const FR_REG_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.66.1"; // Spatial Registration Storage
const FR_DEFORMABLE_REG_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.66.3"; // Deformable Spatial Registration Storage
const FR_REGISTRABLE_MODALITIES = Object.freeze(new Set(["CT", "MR", "PT"]));

// ---- 4x4 row-major matrices ----

function frIdentity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function frTranslation(t) {
  return [1, 0, 0, t[0], 0, 1, 0, t[1], 0, 0, 1, t[2], 0, 0, 0, 1];
}

function frIsMatrix(m) {
  return Array.isArray(m) && m.length === 16 && m.every((v) => Number.isFinite(Number(v)));
}

function frMultiply(a, b) {
  const out = new Array(16).fill(0);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[i * 4 + k] * b[k * 4 + j];
      out[i * 4 + j] = sum;
    }
  }
  return out;
}

// Inverse of an affine matrix (last row 0 0 0 1): the 3x3 inverted by cofactors, then -R^-1 t. Null when singular.
function frInvert(m) {
  const [a, b, c, tx, d, e, f, ty, g, h, i, tz] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const r = [
    A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det,
  ];
  return [
    r[0], r[1], r[2], -(r[0] * tx + r[1] * ty + r[2] * tz),
    r[3], r[4], r[5], -(r[3] * tx + r[4] * ty + r[5] * tz),
    r[6], r[7], r[8], -(r[6] * tx + r[7] * ty + r[8] * tz),
    0, 0, 0, 1,
  ];
}

function frApplyPoint(m, p) {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ];
}

// A direction (no translation), renormalised: the rotation part of a rigid matrix keeps unit length anyway.
function frApplyDirection(m, v) {
  const out = [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[4] * v[0] + m[5] * v[1] + m[6] * v[2], m[8] * v[0] + m[9] * v[1] + m[10] * v[2]];
  const n = Math.hypot(out[0], out[1], out[2]);
  return n < 1e-12 ? out : [out[0] / n, out[1] / n, out[2] / n];
}

function frIsIdentity(m, eps = 1e-9) {
  const id = frIdentity();
  return frIsMatrix(m) && m.every((v, i) => Math.abs(v - id[i]) <= eps);
}

function frTranslationOf(m) {
  return [m[3], m[7], m[11]];
}

// The rotation angle (degrees) of the 3x3 part: 0 for a translation.
function frRotationAngleDeg(m) {
  const cos = Math.max(-1, Math.min(1, (m[0] + m[5] + m[10] - 1) / 2));
  return (Math.acos(cos) * 180) / Math.PI;
}

// A rotation of `deg` degrees about unit `axis` through `center`, as a matrix (tests, synthetic data).
function frRotationAbout(axis, deg, center = [0, 0, 0]) {
  const [x, y, z] = axis;
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  const t = 1 - c;
  const R = [
    t * x * x + c, t * x * y - s * z, t * x * z + s * y, 0,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x, 0,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c, 0,
    0, 0, 0, 1,
  ];
  return frMultiply(frTranslation(center), frMultiply(R, frTranslation([-center[0], -center[1], -center[2]])));
}

// ---- Frames ----

function frFrameKey(descriptor) {
  if (!descriptor) return null;
  if (descriptor.frameOfReferenceUID) return descriptor.frameOfReferenceUID;
  return descriptor.seriesInstanceUID ? `series:${descriptor.seriesInstanceUID}` : null;
}

const frPairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// May these two panes be registered to each other at all: the same patient (or one side unknown), both volumetric
// cross-sectional (CT/MR/PT), neither a scout/localizer nor a breast image, and in different frames.
function frRegistrable(a, b) {
  if (!a || !b) return false;
  if (a.patientId && b.patientId && a.patientId !== b.patientId) return false;
  if (!FR_REGISTRABLE_MODALITIES.has(a.modality) || !FR_REGISTRABLE_MODALITIES.has(b.modality)) return false;
  if (a.isScout || b.isScout || a.isBreast || b.isBreast) return false;
  const ka = frFrameKey(a);
  const kb = frFrameKey(b);
  return !!(ka && kb && ka !== kb);
}

class FrameRegistry {
  constructor() {
    this.edges = new Map(); // pairKey -> { moving, fixed, matrix (moving -> fixed), source, type, quality, stored, meta, provisional }
    this.useScannerCoordinates = false;
    this._listeners = [];
  }

  onChange(fn) {
    this._listeners.push(fn);
    return () => { this._listeners = this._listeners.filter((l) => l !== fn); };
  }

  _changed() {
    this._listeners.forEach((fn) => {
      try { fn(); } catch (error) { console.warn("[registration] listener failed", error); }
    });
  }

  // -> true when the edge was set. A weaker source never replaces a stronger one unless `force` (a reader's explicit
  // action); an equal one does (a newer estimate, a stored record replacing the session's own).
  setEdge(edge, { force = false } = {}) {
    if (!edge || !edge.moving || !edge.fixed || edge.moving === edge.fixed || !frIsMatrix(edge.matrix)) return false;
    if (!frInvert(edge.matrix)) return false;
    const key = frPairKey(edge.moving, edge.fixed);
    const existing = this.edges.get(key);
    if (existing && !force && (FR_SOURCE_RANK[existing.source] || 0) > (FR_SOURCE_RANK[edge.source] || 0)) return false;
    this.edges.set(key, {
      moving: edge.moving,
      fixed: edge.fixed,
      matrix: edge.matrix.map(Number),
      source: edge.source || "auto",
      type: edge.type || (frRotationAngleDeg(edge.matrix) > 1e-6 ? "rigid" : "translation"),
      quality: edge.quality || null,
      stored: !!edge.stored,
      meta: edge.meta || null,
      provisional: !!edge.provisional,
    });
    this._changed();
    return true;
  }

  removeEdge(a, b) {
    const removed = this.edges.delete(frPairKey(a, b));
    if (removed) this._changed();
    return removed;
  }

  // The direct edge between two frames, with its matrix oriented from -> to (null when none).
  getEdge(from, to) {
    const edge = this.edges.get(frPairKey(from, to));
    if (!edge) return null;
    const matrix = edge.moving === from ? edge.matrix : frInvert(edge.matrix);
    return matrix ? { edge, matrix } : null;
  }

  // from -> to: identity for one frame, else the composition along the shortest path of at most FR_MAX_HOPS edges
  // (breadth first). -> { matrix, edges: [edge...] } | null.
  transform(from, to) {
    if (!from || !to) return null;
    if (from === to) return { matrix: frIdentity(), edges: [] };
    const seen = new Set([from]);
    let frontier = [{ key: from, matrix: frIdentity(), edges: [] }];
    for (let hop = 0; hop < FR_MAX_HOPS && frontier.length; hop++) {
      const next = [];
      for (const node of frontier) {
        for (const edge of this.edges.values()) {
          const other = edge.moving === node.key ? edge.fixed : edge.fixed === node.key ? edge.moving : null;
          if (!other || seen.has(other)) continue;
          const step = this.getEdge(node.key, other);
          if (!step) continue;
          const reached = { key: other, matrix: frMultiply(step.matrix, node.matrix), edges: [...node.edges, edge] };
          if (other === to) return { matrix: reached.matrix, edges: reached.edges };
          seen.add(other);
          next.push(reached);
        }
      }
      frontier = next;
    }
    return null;
  }

  clear({ keepDicom = false } = {}) {
    for (const [key, edge] of [...this.edges.entries()]) {
      if (keepDicom && edge.source === "dicom-reg") continue;
      this.edges.delete(key);
    }
    this._changed();
  }
}

// ---- DICOM Spatial Registration objects (study metadata, flat keyword JSON) ----

function frSeqItems(value) {
  if (Array.isArray(value)) return value.filter((v) => v && typeof v === "object");
  if (value && typeof value === "object" && Array.isArray(value.Value)) return frSeqItems(value.Value);
  return [];
}

function frText(value) {
  if (Array.isArray(value)) return value.length ? frText(value[0]) : "";
  if (value && typeof value === "object") return Object.prototype.hasOwnProperty.call(value, "Value") ? frText(value.Value) : "";
  return value == null ? "" : String(value).trim();
}

function frNumbers(value) {
  if (Array.isArray(value)) return value.flatMap((v) => frNumbers(v));
  if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "Value")) return frNumbers(value.Value);
  if (value == null || value === "") return [];
  return String(value).split("\\").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
}

// A MatrixSequence (one or more FrameOfReferenceTransformationMatrix items, applied in the order listed) -> one matrix.
function frComposeMatrixSequence(items) {
  let out = frIdentity();
  let type = "RIGID";
  let any = false;
  for (const item of items) {
    const values = frNumbers(item.FrameOfReferenceTransformationMatrix);
    if (values.length !== 16) return null;
    out = frMultiply(values, out);
    const t = frText(item.FrameOfReferenceTransformationMatrixType).toUpperCase();
    if (t && t !== "RIGID") type = t;
    any = true;
  }
  return any ? { matrix: out, matrixType: type } : null;
}

/**
 * One REG instance's metadata -> { sopInstanceUid, frameOfReferenceUid (the REG's own = the fixed frame), deformable,
 * edges: [{ moving, fixed, matrix, matrixType }] } or null when it is not a registration object. A rigid Spatial
 * Registration item maps its FrameOfReferenceUID into the REG's; a Deformable Spatial Registration contributes only its
 * PreDeformationMatrixRegistrationSequence (the rigid part: `deformable` says the rest is not applied). Identity items
 * for the REG's own frame and non-rigid matrices (RIGID_SCALE / AFFINE are kept: the frame graph is affine) are kept;
 * an item whose matrix cannot be read is skipped.
 */
function frParseSpatialRegistration(metadata) {
  if (!metadata) return null;
  const sopClass = frText(metadata.SOPClassUID);
  if (sopClass !== FR_REG_SOP_CLASS && sopClass !== FR_DEFORMABLE_REG_SOP_CLASS) return null;
  const fixed = frText(metadata.FrameOfReferenceUID);
  if (!fixed) return null;
  const edges = [];
  if (sopClass === FR_REG_SOP_CLASS) {
    for (const item of frSeqItems(metadata.RegistrationSequence)) {
      const moving = frText(item.FrameOfReferenceUID);
      if (!moving || moving === fixed) continue;
      const matrixItems = frSeqItems(item.MatrixRegistrationSequence).flatMap((m) => frSeqItems(m.MatrixSequence));
      const composed = frComposeMatrixSequence(matrixItems);
      if (composed) edges.push({ moving, fixed, ...composed });
    }
  } else {
    for (const item of frSeqItems(metadata.DeformableRegistrationSequence)) {
      const moving = frText(item.SourceFrameOfReferenceUID);
      if (!moving || moving === fixed) continue;
      const pre = frSeqItems(item.PreDeformationMatrixRegistrationSequence);
      const composed = pre.length ? frComposeMatrixSequence(pre) : { matrix: frIdentity(), matrixType: "RIGID" };
      if (composed) edges.push({ moving, fixed, ...composed });
    }
  }
  return {
    sopInstanceUid: frText(metadata.SOPInstanceUID) || null,
    seriesInstanceUid: frText(metadata.SeriesInstanceUID) || null,
    frameOfReferenceUid: fixed,
    deformable: sopClass === FR_DEFORMABLE_REG_SOP_CLASS,
    contentLabel: frText(metadata.ContentLabel) || null,
    edges,
  };
}

if (typeof module === "object" && module.exports) {
  module.exports = {
    FR_SOURCE_RANK, FR_REG_SOP_CLASS, FR_DEFORMABLE_REG_SOP_CLASS, FrameRegistry, frIdentity, frTranslation, frMultiply, frInvert,
    frApplyPoint, frApplyDirection, frIsIdentity, frIsMatrix, frTranslationOf, frRotationAngleDeg, frRotationAbout, frFrameKey,
    frPairKey, frRegistrable, frParseSpatialRegistration,
  };
}

// What other files use.
Object.assign(DV, { FR_REGISTRABLE_MODALITIES, frIdentity, frTranslation, frIsMatrix, frMultiply, frInvert,
  frApplyPoint, frApplyDirection, frIsIdentity, frTranslationOf, frRotationAngleDeg, frFrameKey, frPairKey,
  frRegistrable, FrameRegistry, frParseSpatialRegistration });
})((globalThis.DV = globalThis.DV || {}));
