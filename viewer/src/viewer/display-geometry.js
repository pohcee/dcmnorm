/**
 * Display rules engine for hanging protocols.
 *
 * Instance metadata + pane size + a pane's `display` rule ({orient, align, size}) -> the view, in
 * ViewportController.viewerImageState's own units: {zoom, panX, panY, rotation, flipH, flipV, notes}.
 *   zoom      - multiple of the pane fit `min(paneW / Columns, paneH / Rows)` (getNativeZoomInfo's fitScale, which
 *               does not account for rotation; neither does this module, so the numbers mean the same thing);
 *   panX/Y    - CSS px from the centred position;
 *   rotation  - 0 | 90 | 180 | 270 degrees, clockwise on screen (CSS rotate, y down);
 *   flipH/V   - mirror before rotating.
 *
 * Transform (the same math as DVMeasurements.makeProjection, which follows applyViewerImageState's
 * `translate(pan) scale(zoom) rotate(rotation) scale(fx, fy)` about the pane centre over object-fit: contain):
 *   lx = (x - W/2) * fit * fx,  ly = (y - H/2) * fit * fy
 *   sx = paneW/2 + panX + zoom * (lx cos - ly sin),  sy = paneH/2 + panY + zoom * (lx sin + ly cos)
 *
 * Orientation: Patient Orientation gives the patient directions of the stored row (towards the right) and column
 * (towards the bottom), reduced to their main letters (`FR` -> `F`); without it, ImageOrientationPatient does. Of the eight flips / quarter turns, the one that
 * maps them onto `orient` is chosen. Canonical form: without a quarter turn always flips only (a 180-degree turn is
 * written flipH + flipV, rotation 0); the four transposing cases are rotation 90 or 270 alone, else rotation 90 with
 * one flip.
 *
 * Physical size (7.3/7.4): DVMeasurements.resolveCalibration, so the measurement tool and the sizing agree (PixelSpacing
 * first, then ImagerPixelSpacing / EstimatedRadiographicMagnificationFactor, then ImagerPixelSpacing at the detector).
 * The CSS transform is a uniform scale, so anisotropic pixels are sized by their geometric mean spacing.
 *
 * Tissue box: tissueBoundingBox reads a small ImageData-like {width, height, data: RGBA} (the first server render
 * drawn into a canvas of at most 256 px); scaleBox turns the result into image pixels.
 *
 * UMD: `DVDisplayGeometry` in the browser (load after measurements.js), CommonJS under node
 * (test/display-geometry.test.js). Pure: no DOM.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./measurements"));
  else root.DVDisplayGeometry = factory(null, root);
})(typeof globalThis !== "undefined" ? globalThis : this, function (MeasurementsModule, root) {
  "use strict";
  // The viewer's i18n.js; a test that runs this file by itself has none: English.
  const { t: tr } = typeof DVI18n !== "undefined" ? DVI18n
    : typeof require === "function" ? require("./i18n.js") : { t: (s, p) => (p ? s.replace(/\{(\w+)\}/g, (a, k) => (k in p ? String(p[k]) : a)) : s) };

  const Measurements = () => MeasurementsModule || (root && root.DVMeasurements) || null;

  // ---- helpers ------------------------------------------------------------------------------------------------------

  function items(raw) {
    if (Array.isArray(raw)) return raw.filter((o) => o && typeof o === "object" && !Array.isArray(o));
    if (raw && typeof raw === "object") return [raw];
    return [];
  }
  function positive(v) {
    const n = Number(Array.isArray(v) ? v[0] : v);
    return n > 0 ? n : null;
  }

  // ---- patient directions -------------------------------------------------------------------------------------------

  const OPPOSITE = Object.freeze({ A: "P", P: "A", R: "L", L: "R", H: "F", F: "H" });
  const AXIS = Object.freeze({ A: "AP", P: "AP", R: "LR", L: "LR", H: "HF", F: "HF" });

  function mainLetter(value) {
    const s = String(value == null ? "" : value).trim().toUpperCase();
    const c = s.charAt(0);
    return OPPOSITE[c] ? c : null;
  }

  // [a, b] of two main letters on different axes, or null. Accepts "P\\L", ["P", "L"], ["P\\L"].
  function directionPair(raw) {
    if (raw == null) return null;
    let parts;
    if (Array.isArray(raw)) parts = raw.length === 1 ? String(raw[0] == null ? "" : raw[0]).split("\\") : raw;
    else parts = String(raw).split("\\");
    if (parts.length !== 2) return null;
    const a = mainLetter(parts[0]);
    const b = mainLetter(parts[1]);
    if (!a || !b || AXIS[a] === AXIS[b]) return null;
    return [a, b];
  }

  // ImageOrientationPatient (six direction cosines, as numbers, strings, or one "a\\b\\..." string) -> [row, col] or null.
  function cosines(raw) {
    if (raw == null) return null;
    let parts = Array.isArray(raw) ? raw : [raw];
    if (parts.length === 1) parts = String(parts[0] == null ? "" : parts[0]).split("\\");
    const values = parts.map((v) => (typeof v === "string" && !v.trim() ? NaN : Number(v)));
    if (values.length < 6 || values.slice(0, 6).some((v) => !Number.isFinite(v))) return null;
    return [values.slice(0, 3), values.slice(3, 6)];
  }

  // A patient-space direction (LPS: +x left, +y posterior, +z head) -> its letters, strongest component first.
  function vectorLetters(v) {
    return [["L", "R"], ["P", "A"], ["H", "F"]]
      .map(([plus, minus], i) => ({ letter: v[i] >= 0 ? plus : minus, size: Math.abs(v[i]) }))
      .filter((c) => c.size > 1e-6)
      .sort((a, b) => b.size - a.size);
  }

  // The letter for one direction: its strongest component, or, when `axes` (the rule's wanted axes) is given and the
  // strongest is not among them, a component that is (it must still be at least 0.5, within 60 degrees). An oblique
  // view (an MLO at ~45 degrees) has two near-equal components; which one Patient Orientation would name first is the
  // modality's choice (Siemens 2D L-MLO says "A\\FR" while its tomo leans R), so the rule's axes decide.
  const MIN_COMPONENT = 0.5;
  function directionLetter(v, skipAxis, axes) {
    const usable = vectorLetters(v).filter((c) => AXIS[c.letter] !== skipAxis);
    if (!usable.length) return null;
    const hinted = axes && usable.find((c) => c.size >= MIN_COMPONENT && axes.includes(AXIS[c.letter]));
    return (hinted || usable[0]).letter;
  }

  function orientationFromCosines(raw, wanted) {
    const rc = cosines(raw);
    if (!rc) return null;
    const w = wanted ? directionPair(wanted) : null;
    const axes = w ? [AXIS[w[0]], AXIS[w[1]]] : null;
    const row = directionLetter(rc[0], null, axes);
    const col = row && directionLetter(rc[1], AXIS[row], axes);
    return row && col ? [row, col] : null;
  }

  /**
   * -> [rowDir, colDir] main letters (frame level first for enhanced objects) or null. Patient Orientation first; without
   * it (Siemens tomosynthesis stored as CT images has none) the directions come from ImageOrientationPatient
   * (PlaneOrientationSequence for enhanced objects). `wanted` (the rule's orient, optional) only settles an oblique
   * ImageOrientationPatient between two strong components; Patient Orientation is never second-guessed.
   */
  function patientOrientation(metadata, frameIndex = 0, wanted = null) {
    const md = metadata && typeof metadata === "object" ? metadata : {};
    const perFrame = items(md.PerFrameFunctionalGroupsSequence)[Math.max(0, frameIndex || 0)];
    const shared = items(md.SharedFunctionalGroupsSequence)[0];
    for (const group of [perFrame, shared]) {
      const inFrame = group && items(group.PatientOrientationInFrameSequence)[0];
      const pair = inFrame && directionPair(inFrame.PatientOrientation);
      if (pair) return pair;
    }
    const pair = directionPair(md.PatientOrientation);
    if (pair) return pair;
    for (const group of [perFrame, shared]) {
      const plane = group && items(group.PlaneOrientationSequence)[0];
      const fromPlane = plane && orientationFromCosines(plane.ImageOrientationPatient, wanted);
      if (fromPlane) return fromPlane;
    }
    return orientationFromCosines(md.ImageOrientationPatient, wanted);
  }

  // Screen vector ([1,0] right, [0,1] down, ...) of patient direction `d` when the screen shows `wanted`.
  function screenVector(d, wanted) {
    if (d === wanted[0]) return [1, 0];
    if (d === OPPOSITE[wanted[0]]) return [-1, 0];
    if (d === wanted[1]) return [0, 1];
    if (d === OPPOSITE[wanted[1]]) return [0, -1];
    return null;
  }

  // The linear part R(rotation) * diag(fx, fy) applied to an image vector.
  function applyLinear(v, { rotation = 0, flipH = false, flipV = false }) {
    const rad = (Number(rotation) * Math.PI) / 180;
    const cos = Math.round(Math.cos(rad) * 1e9) / 1e9;
    const sin = Math.round(Math.sin(rad) * 1e9) / 1e9;
    const x = v[0] * (flipH ? -1 : 1);
    const y = v[1] * (flipV ? -1 : 1);
    return [x * cos - y * sin, x * sin + y * cos];
  }

  // Preference order: flips only, then a quarter turn alone, then a quarter turn with one flip.
  const CANDIDATES = Object.freeze([
    { rotation: 0, flipH: false, flipV: false },
    { rotation: 0, flipH: true, flipV: false },
    { rotation: 0, flipH: false, flipV: true },
    { rotation: 0, flipH: true, flipV: true },
    { rotation: 90, flipH: false, flipV: false },
    { rotation: 270, flipH: false, flipV: false },
    { rotation: 90, flipH: true, flipV: false },
    { rotation: 90, flipH: false, flipV: true },
  ]);

  /**
   * stored, wanted: [toRight, toBottom] patient directions (letters, strings or arrays as patientOrientation reads them).
   * -> {flipH, flipV, rotation} mapping stored onto wanted, or null when either is unusable or they span other axes.
   */
  function orientTransform(stored, wanted) {
    const s = directionPair(stored);
    const w = directionPair(wanted);
    if (!s || !w) return null;
    const ex = screenVector(s[0], w);
    const ey = screenVector(s[1], w);
    if (!ex || !ey) return null;
    for (const c of CANDIDATES) {
      const a = applyLinear([1, 0], c);
      const b = applyLinear([0, 1], c);
      if (a[0] === ex[0] && a[1] === ex[1] && b[0] === ey[0] && b[1] === ey[1]) return { ...c };
    }
    return null;
  }

  // ---- view modifiers -----------------------------------------------------------------------------------------------

  // CID 4015 (View Modifier for Mammography). SRT codes from the standard; the SCT equivalents are best effort, the
  // meaning text is matched too.
  const SPOT_MAG_CODES = new Set(["R-102D6", "R-102D7", "399163008", "399055006"]);
  const SPOT_MAG_TEXT = /magnif|spot/i;

  /** True for a magnification or spot compression view (View Modifier Code Sequence, top level or in View Code). */
  function isSpotOrMagnification(metadata) {
    const md = metadata && typeof metadata === "object" ? metadata : {};
    const modifiers = items(md.ViewModifierCodeSequence);
    for (const view of items(md.ViewCodeSequence)) modifiers.push(...items(view.ViewModifierCodeSequence));
    return modifiers.some((code) => {
      const value = String(code.CodeValue == null ? "" : code.CodeValue).trim().toUpperCase();
      return SPOT_MAG_CODES.has(value) || SPOT_MAG_TEXT.test(String(code.CodeMeaning || ""));
    });
  }

  // ---- physical size ------------------------------------------------------------------------------------------------

  /** -> {mmPerPxRow, mmPerPxCol, source, detector?} or null (uncalibrated / ultrasound-only). */
  function physicalSize(metadata, frameIndex = 0) {
    const M = Measurements();
    if (!M || typeof M.resolveCalibration !== "function") return null;
    const cal = M.resolveCalibration(metadata, { frameIndex });
    if (!cal || !cal.calibrated) return null;
    const out = { mmPerPxRow: cal.rowMm, mmPerPxCol: cal.colMm, source: cal.source };
    if (cal.detector) out.detector = true;
    return out;
  }

  const mmPerPx = (phys) => Math.sqrt(phys.mmPerPxRow * phys.mmPerPxCol);

  function imageSize(metadata) {
    const md = metadata && typeof metadata === "object" ? metadata : {};
    const width = positive(md.Columns);
    const height = positive(md.Rows);
    return width && height ? { width, height } : null;
  }

  /** The image-pixel rectangle used for sizing: tissueBox when usable, else the whole image. */
  function fitBox(metadata, tissueBox) {
    const size = imageSize(metadata);
    if (tissueBox && tissueBox.width > 0 && tissueBox.height > 0 && Number.isFinite(tissueBox.x) && Number.isFinite(tissueBox.y)) {
      return { x: tissueBox.x, y: tissueBox.y, width: tissueBox.width, height: tissueBox.height };
    }
    return size ? { x: 0, y: 0, width: size.width, height: size.height } : null;
  }

  // ---- the view -----------------------------------------------------------------------------------------------------

  const NOMINAL_MM_PER_CSS_PX = 25.4 / 96;
  const IDENTITY = Object.freeze({ rotation: 0, flipH: false, flipV: false });

  // A note of computeView's as the HUD shows it: the notes themselves stay English, code compares them.
  function noteText(note) {
    switch (note) {
      case "orientation unknown": return tr("orientation unknown");
      case "no physical size": return tr("no physical size");
      case "spot/magnification view: not in group": return tr("spot/magnification view: not in group");
      case "no group scale": return tr("no group scale");
      case "uncalibrated": return tr("uncalibrated");
    }
    const align = /^align (.+): not in the image plane$/.exec(String(note));
    return align ? tr("align {side}: not in the image plane", { side: align[1] }) : note;
  }

  // The orientation part of a rule: {transform, stored, notes}.
  function resolveOrientation(metadata, frameIndex, rule) {
    const stored = patientOrientation(metadata, frameIndex, rule && rule.orient);
    const notes = [];
    let transform = { ...IDENTITY };
    if (rule && rule.orient) {
      const t = stored ? orientTransform(stored, rule.orient) : null;
      if (t) transform = t;
      else notes.push("orientation unknown");
    }
    return { transform, stored, notes };
  }

  // Box extent on screen in CSS px per unit scale (image px): swapped for quarter turns.
  function screenExtent(box, transform) {
    const quarter = transform.rotation === 90 || transform.rotation === 270;
    return quarter ? { w: box.height, h: box.width } : { w: box.width, h: box.height };
  }

  /**
   * { metadata, frameIndex, pane: {width, height}, rule: {orient?, align?, size?}, groupScale (CSS px per mm),
   *   mmPerCssPx (station calibration), tissueBox (image px) }
   * -> {zoom, panX, panY, rotation, flipH, flipV, notes: []}
   */
  function computeView({ metadata, frameIndex = 0, pane, rule = {}, groupScale: group = null, mmPerCssPx = null, tissueBox = null } = {}) {
    rule = rule || {};
    const { transform, stored, notes } = resolveOrientation(metadata, frameIndex, rule);
    const view = { zoom: 1, panX: 0, panY: 0, rotation: transform.rotation, flipH: transform.flipH, flipV: transform.flipV, notes };
    const size = imageSize(metadata);
    const paneW = pane && Number(pane.width);
    const paneH = pane && Number(pane.height);
    if (!size || !(paneW > 0) || !(paneH > 0)) return view;
    const fit = Math.min(paneW / size.width, paneH / size.height);

    // Zoom.
    const mode = rule.size || "fit";
    let sized = false;
    if (mode === "group" || mode === "true") {
      const phys = physicalSize(metadata, frameIndex);
      let pxPerMm = null;
      if (!phys) notes.push("no physical size");
      else if (mode === "group") {
        if (isSpotOrMagnification(metadata)) notes.push("spot/magnification view: not in group");
        else if (group > 0) pxPerMm = group;
        else notes.push("no group scale");
      } else {
        let mmCss = Number(mmPerCssPx);
        if (!(mmCss > 0)) {
          mmCss = NOMINAL_MM_PER_CSS_PX;
          notes.push("uncalibrated");
        }
        pxPerMm = 1 / mmCss;
      }
      if (pxPerMm) {
        // CSS px per image px = fit * zoom = pxPerMm * mm per image px.
        view.zoom = (pxPerMm * mmPerPx(phys)) / fit;
        sized = true;
      }
    }

    const z = view.zoom;
    const project = (p) => {
      const v = applyLinear([(p[0] - size.width / 2) * fit, (p[1] - size.height / 2) * fit], transform);
      return [paneW / 2 + z * v[0], paneH / 2 + z * v[1]]; // pan 0
    };

    // Centre the fit box (group/true sizing) on both axes; alignment below overrides its axis.
    if (sized) {
      const box = fitBox(metadata, tissueBox);
      const c = project([box.x + box.width / 2, box.y + box.height / 2]);
      view.panX = paneW / 2 - c[0];
      view.panY = paneH / 2 - c[1];
    }

    // Justification: the image edge in each align direction touches the pane edge on its side.
    const align = rule.align ? (Array.isArray(rule.align) ? rule.align : [rule.align]) : [];
    for (const raw of align) {
      const d = mainLetter(raw);
      if (!d) continue;
      if (!stored) {
        if (!notes.includes("orientation unknown")) notes.push("orientation unknown");
        continue;
      }
      // Edge midpoint and outward normal in image space.
      let edge;
      if (d === stored[0]) edge = { p: [size.width, size.height / 2], n: [1, 0] };
      else if (d === OPPOSITE[stored[0]]) edge = { p: [0, size.height / 2], n: [-1, 0] };
      else if (d === stored[1]) edge = { p: [size.width / 2, size.height], n: [0, 1] };
      else if (d === OPPOSITE[stored[1]]) edge = { p: [size.width / 2, 0], n: [0, -1] };
      else {
        notes.push(`align ${d}: not in the image plane`);
        continue;
      }
      const n = applyLinear(edge.n, transform);
      const s = project(edge.p);
      if (n[0] > 0.5) view.panX = paneW - s[0];
      else if (n[0] < -0.5) view.panX = -s[0];
      else if (n[1] > 0.5) view.panY = paneH - s[1];
      else if (n[1] < -0.5) view.panY = -s[1];
    }
    if (Object.is(view.panX, -0)) view.panX = 0;
    if (Object.is(view.panY, -0)) view.panY = 0;
    return view;
  }

  /**
   * members: [{metadata, frameIndex, pane: {width, height}, rule, tissueBox}] -> the largest CSS px per mm at which every
   * member's fit box (oriented: swapped for quarter turns) fits its pane, or null when no member has a physical size.
   * Spot and magnification views are left out.
   */
  function groupScale(members) {
    let scale = null;
    for (const m of Array.isArray(members) ? members : []) {
      if (!m || isSpotOrMagnification(m.metadata)) continue;
      const phys = physicalSize(m.metadata, m.frameIndex || 0);
      const box = fitBox(m.metadata, m.tissueBox);
      const paneW = m.pane && Number(m.pane.width);
      const paneH = m.pane && Number(m.pane.height);
      if (!phys || !box || !(paneW > 0) || !(paneH > 0)) continue;
      const { transform } = resolveOrientation(m.metadata, m.frameIndex || 0, m.rule);
      const ext = screenExtent(box, transform);
      const mm = mmPerPx(phys);
      const s = Math.min(paneW / (ext.w * mm), paneH / (ext.h * mm));
      if (s > 0 && (scale == null || s < scale)) scale = s;
    }
    return scale;
  }

  // ---- tissue bounding box ------------------------------------------------------------------------------------------

  /**
   * imageData: {width, height, data: RGBA}; alignEdge: "left" | "right" | "top" | "bottom" (optional).
   * -> {x, y, width, height} in imageData pixels, or null when nothing plausible was found.
   */
  function tissueBoundingBox(imageData, { alignEdge = null } = {}) {
    if (!imageData || !(imageData.width > 0) || !(imageData.height > 0) || !imageData.data) return null;
    const W = imageData.width | 0;
    const H = imageData.height | 0;
    const N = W * H;
    const src = imageData.data;
    if (src.length < N * 4) return null;

    const gray = new Uint8Array(N);
    for (let i = 0, j = 0; i < N; i++, j += 4) gray[i] = (src[j] * 299 + src[j + 1] * 587 + src[j + 2] * 114) / 1000;

    // Bright background (inverted display or MONOCHROME1 rendered as is): the border sits at the bright end.
    let borderSum = 0;
    let borderCount = 0;
    for (let x = 0; x < W; x++) {
      borderSum += gray[x] + gray[(H - 1) * W + x];
      borderCount += 2;
    }
    for (let y = 1; y < H - 1; y++) {
      borderSum += gray[y * W] + gray[y * W + W - 1];
      borderCount += 2;
    }
    if (borderSum / borderCount > 127) for (let i = 0; i < N; i++) gray[i] = 255 - gray[i];

    const hist = new Uint32Array(256);
    for (let i = 0; i < N; i++) hist[gray[i]]++;
    let peak = 0;
    for (let v = 1; v < 86; v++) if (hist[v] > hist[peak]) peak = v;
    let high = 255;
    for (let seen = 0, v = 255; v >= 0; v--) {
      seen += hist[v];
      if (seen >= N * 0.01) {
        high = v;
        break;
      }
    }
    const threshold = peak + Math.max(12, Math.round((high - peak) * 0.1));
    if (threshold >= 255) return null;

    // Connected components, 4-neighbour, with one explicit stack (bounded memory).
    const labels = new Int32Array(N);
    const stack = new Int32Array(N);
    let best = null;
    let label = 0;
    for (let start = 0; start < N; start++) {
      if (labels[start] || gray[start] <= threshold) continue;
      label++;
      let top = 0;
      stack[top++] = start;
      labels[start] = label;
      let count = 0;
      let minX = W;
      let minY = H;
      let maxX = -1;
      let maxY = -1;
      while (top > 0) {
        const i = stack[--top];
        const x = i % W;
        const y = (i - x) / W;
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x > 0 && !labels[i - 1] && gray[i - 1] > threshold) { labels[i - 1] = label; stack[top++] = i - 1; }
        if (x < W - 1 && !labels[i + 1] && gray[i + 1] > threshold) { labels[i + 1] = label; stack[top++] = i + 1; }
        if (y > 0 && !labels[i - W] && gray[i - W] > threshold) { labels[i - W] = label; stack[top++] = i - W; }
        if (y < H - 1 && !labels[i + W] && gray[i + W] > threshold) { labels[i + W] = label; stack[top++] = i + W; }
      }
      const touches =
        !alignEdge ||
        (alignEdge === "left" && minX === 0) ||
        (alignEdge === "right" && maxX === W - 1) ||
        (alignEdge === "top" && minY === 0) ||
        (alignEdge === "bottom" && maxY === H - 1);
      if (touches && (!best || count > best.count)) best = { count, minX, minY, maxX, maxY };
    }
    if (!best || best.count < N * 0.02 || best.count > N * 0.99) return null;

    const padX = Math.max(1, Math.round(W * 0.02));
    const padY = Math.max(1, Math.round(H * 0.02));
    const x0 = Math.max(0, best.minX - padX);
    const y0 = Math.max(0, best.minY - padY);
    const x1 = Math.min(W, best.maxX + 1 + padX);
    const y1 = Math.min(H, best.maxY + 1 + padY);
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  /** A box in a fromW x fromH raster -> the same box in toW x toH (e.g. canvas -> image pixels). */
  function scaleBox(box, fromW, fromH, toW, toH) {
    if (!box || !(fromW > 0) || !(fromH > 0) || !(toW > 0) || !(toH > 0)) return null;
    const sx = toW / fromW;
    const sy = toH / fromH;
    return { x: box.x * sx, y: box.y * sy, width: box.width * sx, height: box.height * sy };
  }

  return {
    NOMINAL_MM_PER_CSS_PX,
    patientOrientation,
    orientTransform,
    isSpotOrMagnification,
    physicalSize,
    fitBox,
    computeView,
    noteText,
    groupScale,
    tissueBoundingBox,
    scaleBox,
  };
});
