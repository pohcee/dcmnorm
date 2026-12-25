/**
 * DVSlideLink - the pure maths of two whole slides in step (UMD, no DOM; docs/viewer.md "Whole slide images", "Two
 * slides in step"). PaneLinkController moves one slide pane's camera after another's with it.
 *
 * A slide's place is its base level's pixels; between two slides it is a shared unit:
 *   "physical"  both slides have PixelSpacing: micrometres (x by the column spacing, y by the row spacing)
 *   "relative"  either has none: the slide's own width (x / columns, y / columns), so the same share of each slide
 * pairMode(a, b) says which, unitsPerPixel(slide, mode) -> [x, y] units per base pixel.
 *
 * An offset is how the second slide sits against the first, in the units of the pair:
 *   { angle (radians), dx, dy, zoom }   a point u of the first is R(angle) u + (dx, dy) on the second, and the second is
 *                                       drawn `zoom` times as many CSS px per unit as the first
 * ZERO_OFFSET is centres matched and the same size. invertOffset is the same pair seen from the second slide.
 *
 *   followCamera(source, sourceCamera, target, targetCamera, offset)  the target's camera that shows what the source
 *       shows: its centre, its scale (CSS px per unit times zoom) and its turn. Flips are each slide's own: they are kept,
 *       and while only one of the two is mirrored no turn maps one onto the other, so the target keeps its own turn.
 *   offsetBetween(source, sourceCamera, target, targetCamera, previous)  the offset under which the two cameras are in
 *       step as they are now (after one slide was moved alone); the angle stays `previous`'s while one is mirrored.
 *   pairKey(sopA, sopB) -> { key, forward }  one key per pair of slides; forward: the stored offset is a -> b.
 *
 * slide: { sop, columns, rows, pixelSpacingMm: [row, col] mm or null } (slide-model buildSlide's base and
 * pixelSpacingMm). camera: slide-model's { centerX, centerY, scale (CSS px per base px), rotation (radians), flipH, flipV }.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVSlideLink = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ZERO_OFFSET = Object.freeze({ angle: 0, dx: 0, dy: 0, zoom: 1 });

  function spacingOf(slide) {
    const s = slide && slide.pixelSpacingMm;
    if (!Array.isArray(s) || s.length < 2) return null;
    const row = Number(s[0]);
    const col = Number(s[1]);
    return row > 0 && col > 0 ? [row, col] : null;
  }

  function pairMode(a, b) {
    return spacingOf(a) && spacingOf(b) ? "physical" : "relative";
  }

  function unitsPerPixel(slide, mode) {
    const spacing = mode === "physical" ? spacingOf(slide) : null;
    if (spacing) return [spacing[1] * 1000, spacing[0] * 1000];
    const columns = Number(slide && slide.columns) > 0 ? Number(slide.columns) : 1;
    return [1 / columns, 1 / columns];
  }

  // 2 x 2 matrices as [a, b, c, d] = [[a, b], [c, d]].
  const rot = (r) => [Math.cos(r), -Math.sin(r), Math.sin(r), Math.cos(r)];
  const flipOf = (camera) => [camera && camera.flipH ? -1 : 1, 0, 0, camera && camera.flipV ? -1 : 1];
  const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3]];
  const apply = (m, [x, y]) => [m[0] * x + m[1] * y, m[2] * x + m[3] * y];
  const angleOf = (m) => Math.atan2(m[2], m[0]);
  const mirrored = (camera) => !!(camera && camera.flipH) !== !!(camera && camera.flipV);

  function normalizeAngle(a) {
    let r = Number(a) || 0;
    r = ((r + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    return r === -Math.PI ? Math.PI : r;
  }

  function cleanOffset(offset) {
    const o = offset || ZERO_OFFSET;
    const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
    const zoom = num(o.zoom, 1);
    return { angle: normalizeAngle(num(o.angle, 0)), dx: num(o.dx, 0), dy: num(o.dy, 0), zoom: zoom > 0 ? zoom : 1 };
  }

  function followCamera(source, sourceCamera, target, targetCamera, offset) {
    const mode = pairMode(source, target);
    const us = unitsPerPixel(source, mode);
    const ut = unitsPerPixel(target, mode);
    const o = cleanOffset(offset);
    const at = apply(rot(o.angle), [sourceCamera.centerX * us[0], sourceCamera.centerY * us[1]]);
    const scale = (sourceCamera.scale / us[0]) * o.zoom * ut[0];
    // On screen the source is R(rs) Fs (u - c); the target shows T(u) as R(rt) Ft R(angle) (u - c): the same picture when
    // R(rt) = R(rs) M^-1 with M = Ft R(angle) Fs, a turn only while both are mirrored alike.
    let rotation = Number(targetCamera && targetCamera.rotation) || 0;
    if (mirrored(sourceCamera) === mirrored(targetCamera)) {
      rotation = (Number(sourceCamera.rotation) || 0) - angleOf(mul(mul(flipOf(targetCamera), rot(o.angle)), flipOf(sourceCamera)));
    }
    return {
      ...(targetCamera || {}),
      centerX: (at[0] + o.dx) / ut[0],
      centerY: (at[1] + o.dy) / ut[1],
      scale,
      rotation,
      flipH: !!(targetCamera && targetCamera.flipH),
      flipV: !!(targetCamera && targetCamera.flipV),
    };
  }

  function offsetBetween(source, sourceCamera, target, targetCamera, previous = null) {
    const mode = pairMode(source, target);
    const us = unitsPerPixel(source, mode);
    const ut = unitsPerPixel(target, mode);
    let angle = cleanOffset(previous).angle;
    if (mirrored(sourceCamera) === mirrored(targetCamera)) {
      // R(angle) = Ft R(rs - rt) Fs.
      const turn = (Number(sourceCamera.rotation) || 0) - (Number(targetCamera.rotation) || 0);
      angle = angleOf(mul(mul(flipOf(targetCamera), rot(turn)), flipOf(sourceCamera)));
    }
    const at = apply(rot(angle), [sourceCamera.centerX * us[0], sourceCamera.centerY * us[1]]);
    const perUnitSource = sourceCamera.scale / us[0];
    const perUnitTarget = targetCamera.scale / ut[0];
    return cleanOffset({
      angle,
      dx: targetCamera.centerX * ut[0] - at[0],
      dy: targetCamera.centerY * ut[1] - at[1],
      zoom: perUnitSource > 0 ? perUnitTarget / perUnitSource : 1,
    });
  }

  function invertOffset(offset) {
    const o = cleanOffset(offset);
    const back = apply(rot(-o.angle), [o.dx, o.dy]);
    return cleanOffset({ angle: -o.angle, dx: -back[0], dy: -back[1], zoom: 1 / o.zoom });
  }

  // Whether an offset is no offset (`slack`: the size of a unit's rounding, a micrometre or a thousandth of the width).
  function isZeroOffset(offset, mode = "physical") {
    if (!offset) return true;
    const o = cleanOffset(offset);
    const slack = mode === "physical" ? 0.5 : 1e-4;
    return Math.abs(o.angle) < 1e-6 && Math.abs(o.dx) < slack && Math.abs(o.dy) < slack && Math.abs(o.zoom - 1) < 1e-4;
  }

  function pairKey(sopA, sopB) {
    const a = String(sopA);
    const b = String(sopB);
    return a <= b ? { key: `${a}\n${b}`, forward: true } : { key: `${b}\n${a}`, forward: false };
  }

  return Object.freeze({
    ZERO_OFFSET, pairMode, unitsPerPixel, followCamera, offsetBetween, invertOffset, isZeroOffset, pairKey, normalizeAngle,
  });
});
