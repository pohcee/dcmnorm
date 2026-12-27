/**
 * Surfaces (segmentation-surfaces.js) in 3D and over an MPR plane: gpu-segments.js draws them with the segments that are masks, into the same pictures.
 *
 *   DV.drawSurfacesInVolume(textures, items, {...})   triangles with depth, into the picture that the rays have drawn: what is nearer hides what is
 *                                                     behind it, whichever it is. The crop box and the clip plane cut them too
 *   DV.drawSurfacesOnPlane(textures, items, {...})    the lines in which the plane cuts them, as wide as those of the masks
 *
 * The buffers of a mesh are the context's (SegmentTextures.meshes), so two panes hold them once.
 */
(function (DV) {
  "use strict";
  const S = typeof DVSegmentationSurfaces !== "undefined" ? DVSegmentationSurfaces : require("./segmentation-surfaces.js");

  const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  const SOLID_UNIFORMS = [
    "uWorldFromSegment", "uCanvasSize", "uPlaneOrigin", "uPlaneRowDir", "uPlaneColDir", "uPlaneSpacingMm", "uNearFar", "uPoint",
    "uVolumeOrigin", "uVolumeRow", "uVolumeColumn", "uVolumeNormal", "uVolumeSpacing", "uVolumeDims", "uCropMin", "uCropMax", "uClipEnabled", "uClipPoint", "uClipNormal", "uColour",
  ];
  const SOLID_VS = `#version 300 es
layout(location = 0) in vec3 aPoint;
layout(location = 1) in vec3 aNormal;
uniform mat4 uWorldFromSegment;
uniform vec2 uCanvasSize;
uniform vec3 uPlaneOrigin;
uniform vec3 uPlaneRowDir;
uniform vec3 uPlaneColDir;
uniform float uPlaneSpacingMm;
uniform vec2 uNearFar;
uniform float uPoint;   // the size of a point in pixels
out vec3 vWorld;
out vec3 vNormal;
void main() {
  vWorld = (uWorldFromSegment * vec4(aPoint, 1.0)).xyz;
  vNormal = mat3(uWorldFromSegment) * aNormal;
  vec3 d = vWorld - uPlaneOrigin;
  vec2 pixel = vec2(dot(d, uPlaneRowDir), -dot(d, uPlaneColDir)) / uPlaneSpacingMm;
  float depth = (dot(d, normalize(cross(uPlaneRowDir, uPlaneColDir))) - uNearFar.x) / (uNearFar.y - uNearFar.x);
  gl_Position = vec4(pixel / (uCanvasSize * 0.5), depth * 2.0 - 1.0, 1.0);
  gl_PointSize = uPoint;
}
`;
  const SOLID_FS = `#version 300 es
precision highp float;
precision highp int;
in vec3 vWorld;
in vec3 vNormal;
uniform vec3 uPlaneRowDir;
uniform vec3 uPlaneColDir;
uniform float uPoint;
uniform vec3 uVolumeOrigin;
uniform vec3 uVolumeRow;
uniform vec3 uVolumeColumn;
uniform vec3 uVolumeNormal;
uniform vec3 uVolumeSpacing;
uniform vec3 uVolumeDims;
uniform vec3 uCropMin;
uniform vec3 uCropMax;
uniform bool uClipEnabled;
uniform vec3 uClipPoint;
uniform vec3 uClipNormal;
uniform vec4 uColour;
out vec4 fragColor;   // premultiplied
void main() {
  vec3 d = vWorld - uVolumeOrigin;
  vec3 at = vec3(dot(d, uVolumeRow), dot(d, uVolumeColumn), dot(d, uVolumeNormal)) / uVolumeSpacing;
  if (any(lessThan(at, uCropMin * uVolumeDims - 0.5)) || any(greaterThan(at, uCropMax * uVolumeDims - 0.5))) discard;
  if (uClipEnabled && dot(vWorld - uClipPoint, uClipNormal) < 0.0) discard;
  float lit = uPoint > 0.0 || dot(vNormal, vNormal) < 1e-12 ? 1.0 : abs(dot(normalize(vNormal), normalize(cross(uPlaneRowDir, uPlaneColDir))));
  vec3 shaded = uColour.rgb * (0.3 + 0.7 * lit) + vec3(uPoint > 0.0 ? 0.0 : 0.2 * pow(lit, 32.0));
  fragColor = vec4(min(shaded, vec3(1.0)) * uColour.a, uColour.a);
}
`;

  // A line is a rectangle around it that a round pen fits in; how much of a pixel it covers is worked out there.
  const LINE_UNIFORMS = ["uCanvasSize", "uHalf", "uColour"];
  const LINE_VS = `#version 300 es
layout(location = 2) in vec4 aLine;   // its ends, in pixels from the top left
uniform vec2 uCanvasSize;
uniform float uHalf;
out vec2 vAt;
flat out vec4 vLine;
void main() {
  vec2 along = aLine.zw - aLine.xy;
  float size = length(along);
  along = size > 1e-6 ? along / size : vec2(1.0, 0.0);
  vec2 aside = vec2(-along.y, along.x);
  float room = uHalf + 1.0;
  vec2 corner = vec2((gl_VertexID & 1) == 0 ? -1.0 : 1.0, (gl_VertexID & 2) == 0 ? -1.0 : 1.0);
  vAt = (corner.x < 0.0 ? aLine.xy : aLine.zw) + along * corner.x * room + aside * corner.y * room;
  vLine = aLine;
  gl_Position = vec4(vAt.x / uCanvasSize.x * 2.0 - 1.0, 1.0 - vAt.y / uCanvasSize.y * 2.0, 0.0, 1.0);
}
`;
  const LINE_FS = `#version 300 es
precision highp float;
in vec2 vAt;
flat in vec4 vLine;
uniform float uHalf;
uniform vec4 uColour;
out vec4 fragColor;
void main() {
  vec2 along = vLine.zw - vLine.xy;
  float t = clamp(dot(vAt - vLine.xy, along) / max(dot(along, along), 1e-9), 0.0, 1.0);
  float a = uColour.a * clamp(uHalf + 0.5 - length(vAt - vLine.xy - t * along), 0.0, 1.0);
  fragColor = vec4(uColour.rgb * a, a);
}
`;

  /** The mean of the normals of the triangles around each point, the larger ones counting more. */
  function normalsOf({ points: p, triangles }) {
    const out = new Float32Array(p.length);
    for (let i = 0; i < triangles.length; i += 3) {
      const [a, b, c] = [3 * triangles[i], 3 * triangles[i + 1], 3 * triangles[i + 2]];
      const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      const [x, y, z] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      for (const at of [a, b, c]) {
        out[at] += x;
        out[at + 1] += y;
        out[at + 2] += z;
      }
    }
    return out;
  }

  /** The inverse of an affine, 16 numbers row-major. */
  function invert4(m) {
    const [a, b, c, , d, e, f, , g, h, i] = m;
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    const r = [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d].map((v) => v / det);
    const t = [0, 1, 2].map((k) => -(r[3 * k] * m[3] + r[3 * k + 1] * m[7] + r[3 * k + 2] * m[11]));
    return [r[0], r[1], r[2], t[0], r[3], r[4], r[5], t[1], r[6], r[7], r[8], t[2], 0, 0, 0, 1];
  }

  function* shown(items) {
    for (const { model, matrix = null } of items) {
      if (!model.isSurfaces) continue;
      for (const segment of model.segments) {
        if (!segment.visible || segment.opacity <= 0) continue;
        for (const mesh of model.meshesOf(segment.slot)) yield { model, matrix, segment, mesh };
      }
    }
  }
  const colourOf = ({ color, opacity }) => [...color.map((v) => v / 255), opacity];

  function buffersOf(textures, model, mesh) {
    let held = textures.meshes.get(mesh);
    if (held) return held;
    const { gl } = textures;
    held = { model, vao: gl.createVertexArray(), points: gl.createBuffer(), normals: gl.createBuffer(), triangles: gl.createBuffer(), bytes: 2 * mesh.points.byteLength + mesh.triangles.byteLength };
    gl.bindVertexArray(held.vao);
    for (const [at, buffer, data] of [[0, held.points, mesh.points], [1, held.normals, normalsOf(mesh)]]) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, 3, gl.FLOAT, false, 0, 0);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, held.triangles);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.triangles, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    textures.meshes.set(mesh, held);
    return held;
  }

  /** `put(u)` gives the program what it has in common with the rays' (gpu-segments.js). The picture and its depth are bound. */
  function drawSurfacesInVolume(textures, items, { put, pixelRatio = 1 }) {
    const all = [...shown(items)];
    if (!all.length) return;
    const { gl } = textures;
    const u = textures.program("solids", SOLID_FS, SOLID_UNIFORMS, SOLID_VS);
    put(u);
    for (const { model, matrix, segment, mesh } of all) {
      const held = buffersOf(textures, model, mesh);
      gl.uniformMatrix4fv(u.uWorldFromSegment, true, new Float32Array(matrix ? invert4(matrix) : IDENTITY));
      gl.uniform4fv(u.uColour, colourOf(segment));
      const isCloud = !mesh.triangles.length;
      gl.uniform1f(u.uPoint, isCloud ? Math.max(1, 3 * pixelRatio) : 0);
      gl.bindVertexArray(held.vao);
      if (isCloud) gl.drawArrays(gl.POINTS, 0, mesh.points.length / 3);
      else gl.drawElements(gl.TRIANGLES, mesh.triangles.length, gl.UNSIGNED_INT, 0);
    }
    gl.bindVertexArray(null);
  }

  /** plane {origin (of the pane's middle), rowDir, colDir (of length 1), spacing: [mm across, mm down], width, height}; line: device pixels; show(picture) puts one over the pane. */
  function drawSurfacesOnPlane(textures, items, { plane, line, show }) {
    const { gl } = textures;
    const { origin, rowDir, colDir, spacing: [mmX, mmY], width, height } = plane;
    const bySegment = new Map();
    for (const { matrix, segment, mesh } of shown(items)) {
      const turn = (v) => (matrix ? [0, 1, 2].map((k) => matrix[4 * k] * v[0] + matrix[4 * k + 1] * v[1] + matrix[4 * k + 2] * v[2]) : v);
      const u = rowDir.map((v) => v * mmX);
      const v = colDir.map((c) => c * mmY);
      const corner = origin.map((o, k) => o - (u[k] * width) / 2 - (v[k] * height) / 2);
      const from = matrix ? turn(corner).map((c, k) => c + matrix[4 * k + 3]) : corner;
      const lines = S.sectionOf(mesh, { origin: from, u: turn(u), v: turn(v) });
      if (lines.length) bySegment.set(segment, [...(bySegment.get(segment) || []), lines]);
    }
    if (!bySegment.size) return;
    if (!textures.lines) {
      textures.lines = { vao: gl.createVertexArray(), buffer: gl.createBuffer() };
      gl.bindVertexArray(textures.lines.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, textures.lines.buffer);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(2, 1);
      gl.bindVertexArray(null);
    }
    for (const [segment, parts] of bySegment) {
      const picture = textures.target("lines", width, height, { format: gl.RGBA8 });
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.DEPTH_TEST);
      // Lines that touch are one: where two cover a pixel the more counts.
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.MAX);
      const p = textures.program("lines", LINE_FS, LINE_UNIFORMS, LINE_VS);
      gl.uniform2f(p.uCanvasSize, width, height);
      gl.uniform1f(p.uHalf, line / 2);
      gl.uniform4fv(p.uColour, colourOf(segment));
      gl.bindVertexArray(textures.lines.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, textures.lines.buffer);
      for (const lines of parts) {
        gl.bufferData(gl.ARRAY_BUFFER, lines, gl.DYNAMIC_DRAW);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, lines.length / 4);
      }
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.blendEquation(gl.FUNC_ADD);
      show(picture);
    }
  }

  function dropMesh(gl, held) {
    gl.deleteVertexArray(held.vao);
    for (const buffer of [held.points, held.normals, held.triangles]) gl.deleteBuffer(buffer);
  }

  Object.assign(DV, { drawSurfacesInVolume, drawSurfacesOnPlane, dropSurfaceBuffers: dropMesh });
  if (typeof module !== "undefined" && module.exports) module.exports = { normalsOf, invert4 };
})((globalThis.DV = globalThis.DV || {}));
