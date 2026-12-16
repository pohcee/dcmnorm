/**
 * OrientationCube - a small always-fixed-camera widget (see the .viewport-orientation-cube canvas
 * in the pane template) showing patient orientation (L/R, A/P, H/F) plus the CURRENT MPR cut
 * plane as a colored quad inside a wireframe patient-bounds box. Pure 2D canvas - no WebGL/3D
 * library, unnecessary for a ~90px widget - using a fixed isometric-style projection so the
 * "camera" never moves; only the plane quad drawn inside it rotates, which reads more like a
 * compass than an orbiting camera. Reuses the vec3 helpers from mpr-controller.js (mprCross/
 * mprNormalize/mprAdd/mprScale - plain globals, same classic-<script> cross-file reuse as that
 * file's own reuse of viewport-controller.js's vc* helpers).
 */
(function (DV) {
class OrientationCube {
  constructor(canvasEl) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext("2d");
    // Set by ViewportController to MprController#handleDragMove, so dragging the cube drives the
    // exact same rotation as dragging the main image.
    this.onDragRotate = null;
    this._dragging = false;
    this._lastX = 0;
    this._lastY = 0;
    this._wireEvents();
  }

  show() {
    this.canvas.style.display = "block";
  }

  hide() {
    this.canvas.style.display = "none";
  }

  _wireEvents() {
    this.canvas.addEventListener("mousedown", (event) => {
      this._dragging = true;
      const at = DV.ownPoint(event, this.canvas.ownerDocument);
      this._lastX = at.x;
      this._lastY = at.y;
      event.preventDefault();
      event.stopPropagation();
    });
    // The drag's moves/release go to the window the canvas is shown in, which for a pane on a
    // secondary-screen surface is not the global one.
    this._win = (this.canvas.ownerDocument && this.canvas.ownerDocument.defaultView) || window;
    this._onWindowMouseMove = (event) => {
      if (!this._dragging) return;
      if (event.buttons === 0) {
        this._dragging = false;
        return;
      }
      const at = DV.ownPoint(event, this.canvas.ownerDocument);
      const deltaX = at.x - this._lastX;
      const deltaY = at.y - this._lastY;
      this._lastX = at.x;
      this._lastY = at.y;
      if (this.onDragRotate) this.onDragRotate(deltaX, deltaY);
    };
    this._onWindowMouseUp = () => {
      this._dragging = false;
    };
    this._win.addEventListener("mousemove", this._onWindowMouseMove);
    this._win.addEventListener("mouseup", this._onWindowMouseUp);
  }

  // Removes the window-level drag listeners (called on pane teardown - ViewportController.destroy),
  // which would otherwise keep this cube and its pane alive for the window's lifetime.
  destroy() {
    if (!this._win) return;
    this._win.removeEventListener("mousemove", this._onWindowMouseMove);
    this._win.removeEventListener("mouseup", this._onWindowMouseUp);
    this._win = null;
    this._dragging = false;
    this.onDragRotate = null;
  }

  // Fixed isometric-style projection of a patient-space point [x, y, z] (LPS) to 2D canvas
  // coordinates centered at (cx, cy) with the given pixel scale.
  _project(point, cx, cy, scale) {
    const [x, y, z] = point;
    const screenX = (x - y) * Math.cos(Math.PI / 6);
    const screenY = (x + y) * Math.sin(Math.PI / 6) - z;
    return [cx + screenX * scale, cy + screenY * scale];
  }

  // depthFraction: -1 (one boundary of the volume, along the plane's own normal) .. 0 (center)
  // .. +1 (the other boundary) - see MprController.getDepthPosition's `percent` (0..100), which
  // this is `percent/100*2-1` of. Offsets the plane quad (and its normal-direction tip line)
  // along its own normal so it visibly slides through the cube as the user scrolls, instead of
  // always sitting frozen at the cube's center regardless of actual depth.
  render(rowDir, colDir, depthFraction) {
    const canvas = this.canvas;
    const ctx = this.ctx;
    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    const cx = width / 2;
    const cy = height / 2;
    // The wireframe cube's own corners reach +-1.732*scale horizontally and +-2*scale
    // vertically (from the +-1 cube corners run through _project's fixed isometric formula) -
    // 0.3 (an earlier value here) put the vertical extent alone at 4*scale = 1.2x the canvas's
    // own height, guaranteeing the top/bottom corners and H/F labels got clipped by the canvas's
    // own edge. 0.2 keeps the full vertical extent to ~0.8x the canvas height, leaving room for
    // the H/F label text itself (drawn just outside the cube corners) without touching the edge.
    const scale = Math.min(width, height) * 0.2;
    const project = (point) => this._project(point, cx, cy, scale);

    // Canvas-native shadow (not a CSS filter on the canvas element - a drop-shadow filter on a
    // canvas repainted every rotation frame is a known source of compositing/GPU artifacts in
    // some browsers) for legibility over bright image content now that there's no opaque backing
    // panel behind the widget.
    ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
    ctx.shadowBlur = 2;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 1;

    const corners = [];
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (const sz of [-1, 1]) {
          corners.push([sx, sy, sz]);
        }
      }
    }
    const edges = [
      [0, 1], [0, 2], [0, 4], [1, 3], [1, 5], [2, 3],
      [2, 6], [3, 7], [4, 5], [4, 6], [5, 7], [6, 7],
    ];
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.lineWidth = 1;
    for (const [a, b] of edges) {
      const [ax, ay] = project(corners[a]);
      const [bx, by] = project(corners[b]);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }

    ctx.font = "10px sans-serif";
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const labelPoints = [
      { point: [1.3, 0, 0], text: "L" },
      { point: [-1.3, 0, 0], text: "R" },
      { point: [0, 1.3, 0], text: "P" },
      { point: [0, -1.3, 0], text: "A" },
      { point: [0, 0, 1.3], text: "H" },
      { point: [0, 0, -1.3], text: "F" },
    ];
    for (const { point, text } of labelPoints) {
      const [px, py] = project(point);
      ctx.fillText(text, px, py);
    }

    if (!rowDir || !colDir) return;

    const normal = DV.mprNormalize(DV.mprCross(rowDir, colDir));
    const planeCenter = DV.mprScale(normal, typeof depthFraction === "number" ? depthFraction : 0);
    const size = 1.2;
    const quadCorners = [
      DV.mprAdd(planeCenter, DV.mprAdd(DV.mprScale(rowDir, -size), DV.mprScale(colDir, -size))),
      DV.mprAdd(planeCenter, DV.mprAdd(DV.mprScale(rowDir, size), DV.mprScale(colDir, -size))),
      DV.mprAdd(planeCenter, DV.mprAdd(DV.mprScale(rowDir, size), DV.mprScale(colDir, size))),
      DV.mprAdd(planeCenter, DV.mprAdd(DV.mprScale(rowDir, -size), DV.mprScale(colDir, size))),
    ].map(project);

    ctx.beginPath();
    ctx.moveTo(quadCorners[0][0], quadCorners[0][1]);
    for (let i = 1; i < quadCorners.length; i++) {
      ctx.lineTo(quadCorners[i][0], quadCorners[i][1]);
    }
    ctx.closePath();
    ctx.fillStyle = "rgba(80, 160, 255, 0.28)";
    ctx.fill();
    ctx.strokeStyle = "rgba(120, 190, 255, 0.9)";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const centerProjected = project(planeCenter);
    const tipProjected = project(DV.mprAdd(planeCenter, DV.mprScale(normal, 0.5)));
    ctx.strokeStyle = "rgba(255, 210, 90, 0.9)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(centerProjected[0], centerProjected[1]);
    ctx.lineTo(tipProjected[0], tipProjected[1]);
    ctx.stroke();
  }
}

// What other files use.
Object.assign(DV, { OrientationCube });
})((globalThis.DV = globalThis.DV || {}));
